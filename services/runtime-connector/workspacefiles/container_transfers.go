package workspacefiles

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"time"

	"kabiro.dev/services/runtime-connector/internal/procutil"
)

// MaxTransferChunkBytes is the maximum raw byte size of a single upload or
// download transfer chunk (1 MiB -> ~1.33 MiB base64, well under protocol.MaxMessageBytes = 8 MiB).
const MaxTransferChunkBytes = 1 << 20

func transferView(tr *containerTransfer) ContainerView {
	return ContainerView{ID: tr.id, Path: "/" + tr.path, Version: tr.version, Bytes: tr.bytes, NextOffset: tr.written, Complete: tr.complete}
}

func (m *ContainerManager) withTransfer(id, unavailableErr string, fn func(*containerTransfer) (ContainerView, error)) (ContainerView, error) {
	m.mutex.Lock()
	tr := m.transfers[id]
	m.mutex.Unlock()
	if tr == nil {
		return ContainerView{}, errors.New(unavailableErr)
	}
	tr.mu.Lock()
	defer tr.mu.Unlock()
	if tr.released {
		return ContainerView{}, errors.New(unavailableErr)
	}
	return fn(tr)
}

func (m *ContainerManager) resolveTransfer(in ContainerRequest, upload bool, path string, create func() (*containerTransfer, error)) (ContainerView, bool, error) {
	m.mutex.Lock()
	if prev := m.transfers[in.ID]; prev != nil {
		m.mutex.Unlock()
		if prev.upload != upload || prev.path != path || prev.expected != in.Version || (upload && (prev.bytes != in.Bytes || prev.version != in.SHA256)) {
			return ContainerView{}, false, errors.New("transfer identity has different input")
		}
		prev.mu.Lock()
		released, view := prev.released, transferView(prev)
		prev.mu.Unlock()
		if !released {
			return view, true, nil
		}
		if create != nil {
			return ContainerView{}, false, errors.New("transfer handle is unavailable; do not recreate it")
		}
		return ContainerView{}, false, nil
	}
	if len(m.transfers) >= 8 {
		m.mutex.Unlock()
		return ContainerView{}, false, errors.New("active file transfer limit reached")
	}
	if create == nil {
		m.mutex.Unlock()
		return ContainerView{}, false, nil
	}
	tr, err := create()
	if err != nil {
		m.mutex.Unlock()
		return ContainerView{}, false, err
	}
	m.transfers[tr.id] = tr
	view := transferView(tr)
	m.mutex.Unlock()
	return view, true, nil
}

func (m *ContainerManager) BeginUpload(input ContainerRequest) (ContainerView, error) {
	if !procutil.CommandIDPattern.MatchString(input.ID) || input.Bytes < 0 || input.Bytes > maxContainerTransfer || len(input.SHA256) != 64 {
		return ContainerView{}, errors.New("invalid upload identity or size")
	}
	if _, err := hex.DecodeString(input.SHA256); err != nil {
		return ContainerView{}, errors.New("invalid upload digest")
	}
	path, err := containerPath(input.Path)
	if err != nil || path == "." {
		return ContainerView{}, errors.New("invalid upload destination")
	}
	if view, found, err := m.resolveTransfer(input, true, path, nil); found || err != nil {
		return view, err
	}
	mode, err := m.verifyUploadDestination(input.Path, input.Version, "upload destination version changed")
	if err != nil {
		return ContainerView{}, err
	}
	if err := m.verifyParentDir(path); err != nil {
		return ContainerView{}, errors.New("upload destination filesystem is unavailable")
	}
	view, _, err := m.resolveTransfer(input, true, path, func() (*containerTransfer, error) {
		tmp := filepath.Join(filepath.Dir(path), ".kabiro-upload-"+input.ID)
		file, err := m.root.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
		if err != nil {
			return nil, err
		}
		info, err := file.Stat()
		if err != nil {
			file.Close()
			return nil, err
		}
		key, hasKey := fileStatIdentity(file, info)
		return &containerTransfer{
			id: input.ID, path: path, file: file, temporary: tmp, bytes: input.Bytes,
			version: input.SHA256, expected: input.Version, mode: mode, upload: true,
			hasher: sha256.New(), hashValid: true, lastWriteKey: key, hasLastWriteKey: hasKey,
			before: info, expires: time.Now().Add(30 * time.Minute),
		}, nil
	})
	return view, err
}

func (m *ContainerManager) Upload(input ContainerRequest) (ContainerView, error) {
	return m.withTransfer(input.ID, "upload chunk is unavailable", func(tr *containerTransfer) (ContainerView, error) {
		end := input.Offset + int64(len(input.Content))
		if !tr.upload || tr.complete || input.Offset < 0 || input.Offset > tr.bytes || len(input.Content) > MaxTransferChunkBytes || end > tr.bytes {
			return ContainerView{}, errors.New("upload chunk is unavailable")
		}
		if input.Offset < tr.written {
			if end > tr.written {
				return ContainerView{}, errors.New("upload chunk overlaps unconfirmed bytes")
			}
			before := make([]byte, len(input.Content))
			if _, err := tr.file.ReadAt(before, input.Offset); err != nil || !bytes.Equal(before, input.Content) {
				return ContainerView{}, errors.New("repeated upload chunk has different bytes")
			}
			return transferView(tr), nil
		}
		if input.Offset > tr.written {
			return ContainerView{}, errors.New("upload chunk offset must be sequential")
		}
		n, err := tr.file.WriteAt(input.Content, input.Offset)
		if err != nil {
			tr.hashValid = false
			return ContainerView{}, err
		}
		tr.written += int64(n)
		if tr.hashValid && tr.hashOffset == input.Offset {
			_, _ = tr.hasher.Write(input.Content[:n])
			tr.hashOffset += int64(n)
			if tr.written == tr.bytes {
				if statInfo, statErr := tr.file.Stat(); statErr == nil {
					tr.lastWriteKey, tr.hasLastWriteKey = fileStatIdentity(tr.file, statInfo)
				} else {
					tr.hasLastWriteKey = false
				}
			}
		} else {
			tr.hashValid = false
		}
		return transferView(tr), nil
	})
}

func (m *ContainerManager) CommitUpload(input ContainerRequest) (ContainerView, error) {
	return m.withTransfer(input.ID, "upload is unavailable", func(tr *containerTransfer) (ContainerView, error) {
		if !tr.upload {
			return ContainerView{}, errors.New("upload is unavailable")
		}
		if tr.complete {
			return transferView(tr), nil
		}
		if tr.written != tr.bytes {
			return ContainerView{}, errors.New("upload bytes are incomplete")
		}
		info, err := tr.file.Stat()
		if err != nil {
			return ContainerView{}, err
		}
		var version string
		commitKey, hasCommitKey := fileStatIdentity(tr.file, info)
		if tr.hashValid && tr.hashOffset == tr.bytes && tr.hasLastWriteKey && hasCommitKey && commitKey == tr.lastWriteKey && info.Size() == tr.bytes && os.SameFile(tr.before, info) {
			version = hex.EncodeToString(tr.hasher.Sum(nil))
		} else if version, err = computeFileVersion(tr.file, info); err != nil {
			return ContainerView{}, errors.New("upload checksum does not match")
		}
		if version != tr.version {
			return ContainerView{}, errors.New("upload checksum does not match")
		}
		if err := tr.file.Chmod(tr.mode); err != nil {
			return ContainerView{}, err
		}
		if err := tr.file.Sync(); err != nil {
			return ContainerView{}, err
		}
		m.mutex.Lock()
		defer m.mutex.Unlock()
		if _, err := m.verifyUploadDestination("/"+tr.path, tr.expected, "upload destination changed before commit"); err != nil {
			return ContainerView{}, err
		}
		if pathInfo, err := m.root.Lstat(tr.temporary); err != nil || !os.SameFile(info, pathInfo) {
			return ContainerView{}, errors.New("upload temporary identity changed")
		}
		if tr.expected == "" {
			err = m.renameExclusive(tr.temporary, tr.path)
		} else {
			err = m.root.Rename(tr.temporary, tr.path)
		}
		if err != nil {
			return ContainerView{}, err
		}
		tr.complete = true
		return transferView(tr), nil
	})
}

func (m *ContainerManager) BeginDownload(input ContainerRequest) (ContainerView, error) {
	if !procutil.CommandIDPattern.MatchString(input.ID) {
		return ContainerView{}, errors.New("invalid download identity")
	}
	path, err := containerPath(input.Path)
	if err != nil {
		return ContainerView{}, err
	}
	if view, found, err := m.resolveTransfer(input, false, path, nil); found || err != nil {
		return view, err
	}
	file, info, err := m.open(input.Path)
	if err != nil {
		return ContainerView{}, err
	}
	version, err := computeFileVersion(file, info)
	if err != nil || (input.Version != "" && input.Version != version) {
		file.Close()
		if err != nil {
			return ContainerView{}, err
		}
		return ContainerView{}, errors.New("download file version changed")
	}
	created := false
	view, _, err := m.resolveTransfer(input, false, path, func() (*containerTransfer, error) {
		created = true
		return &containerTransfer{id: input.ID, path: path, file: file, bytes: info.Size(), version: version, expected: input.Version, before: info, expires: time.Now().Add(30 * time.Minute)}, nil
	})
	if !created {
		file.Close()
	}
	return view, err
}

func (m *ContainerManager) Download(input ContainerRequest) (ContainerView, error) {
	return m.withTransfer(input.ID, "download is unavailable", func(tr *containerTransfer) (ContainerView, error) {
		if tr.upload || input.Offset < 0 || input.Offset > tr.bytes {
			return ContainerView{}, errors.New("download is unavailable")
		}
		limit := input.Limit
		if limit <= 0 {
			limit = MaxTransferChunkBytes
		}
		if limit > MaxTransferChunkBytes {
			return ContainerView{}, errors.New("download chunk exceeds its bound")
		}
		end := min(tr.bytes, input.Offset+limit)
		content, err := readAtUnchanged(tr.file, tr.before, input.Offset, end-input.Offset, "download file changed")
		if err != nil {
			return ContainerView{}, err
		}
		view := transferView(tr)
		view.Offset, view.NextOffset, view.Content, view.Complete = input.Offset, end, content, end == tr.bytes
		return view, nil
	})
}

func (m *ContainerManager) Status(input ContainerRequest) (ContainerView, error) {
	return m.withTransfer(input.ID, "transfer handle is unavailable; do not recreate it", func(tr *containerTransfer) (ContainerView, error) {
		return transferView(tr), nil
	})
}

func (m *ContainerManager) drainTransfers(match func(*containerTransfer) bool) {
	m.mutex.Lock()
	var victims []*containerTransfer
	for id, tr := range m.transfers {
		if match(tr) {
			victims = append(victims, tr)
			delete(m.transfers, id)
		}
	}
	m.mutex.Unlock()
	for _, tr := range victims {
		m.releaseTransfer(tr)
	}
}

func (m *ContainerManager) Sweep() {
	now := time.Now()
	m.drainTransfers(func(tr *containerTransfer) bool { return !tr.expires.IsZero() && now.After(tr.expires) })
}

func (m *ContainerManager) Release(input ContainerRequest) error {
	m.drainTransfers(func(tr *containerTransfer) bool { return tr.id == input.ID })
	return nil
}

func (m *ContainerManager) releaseTransfer(tr *containerTransfer) {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	if tr.released {
		return
	}
	tr.released = true
	if tr.upload && !tr.complete {
		if info, err := m.root.Lstat(tr.temporary); err == nil && os.SameFile(tr.before, info) {
			_ = m.root.Remove(tr.temporary)
		}
	}
	tr.file.Close()
}

func (m *ContainerManager) Close() {
	m.drainTransfers(func(*containerTransfer) bool { return true })
	m.root.Close()
}
