import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { parseSubstrateProjectTemplate } from "#runtime-kubernetes/substrate-project-template";
import {
  nativeProjectBootstrap,
  nativeProjectDefinition,
} from "../../../../../test/fixtures/native-project";
import { createDesktopVncHandler, type DesktopVncSocketData } from "./desktop-vnc";
import { substrateResourceReservation } from "./substrate-resources";
import {
  renderSubstrateBrowserTemplate,
  renderSubstrateTemplate,
  substrateBootstrapCA,
} from "./substrate-template";

const img = (name: string, ch: string) => `registry.test/${name}@sha256:${ch.repeat(64)}`;
const repoURL = "https://kabiro.test/internal/runtime-source/owned/repository-capability";

function fixture() {
  const project = parseSubstrateProjectTemplate(
    JSON.stringify({
      containers: [
        {
          name: "work",
          image: img("project", "a"),
          command: ["/bin/sh", "-ec"],
          args: ["printf '%s\\n' \"$MODE\"; ./prepare", "--", "two words"],
          env: [
            { name: "MODE", value: `literal \${NOT_EXPANDED}` },
            { name: "EMPTY", value: "" },
          ],
          volumeMounts: [
            { name: "source", mountPath: "/workspaces/monorepo" },
            { name: "work-cache", mountPath: "/home/project/.cache" },
          ],
        },
        {
          name: "database",
          image: img("postgres", "b"),
          command: ["/usr/local/bin/docker-entrypoint.sh", "postgres"],
          args: ["-c", "log_line_prefix=%m [%p] ", "-c", "port=15432"],
          env: [{ name: "PGDATA", value: "/var/lib/postgresql/data" }],
          volumeMounts: [{ name: "database", mountPath: "/var/lib/postgresql/data" }],
          wakeupProbe: { httpGet: { path: "/ready", port: 15433 }, timeoutSeconds: 120 },
        },
        {
          name: "cache",
          image: img("cache", "c"),
          command: ["/usr/local/bin/cache-server", "--no-daemon"],
        },
      ],
      volumes: [
        { name: "source", durableDir: {} },
        { name: "work-cache", durableDir: {} },
        { name: "database", durableDir: {} },
      ],
    }),
  );
  const config = {
    workloadImage: img("kabiro", "f"),
    workerSelector: { "kabiro.dev/deployment": "owned", "kubernetes.io/arch": "arm64" },
  };
  const bootstrap = {
    projectTemplate: { path: ".kabiro/actor-template.json", sha256: "d".repeat(64) },
    assignment: {
      version: 1,
      runtimeAttemptId: "owned-attempt",
      generation: 3,
      workspaceFolder: "/old/control/project",
      remoteWorkspaceFolder: "/old/project",
      checkoutFolder: "/old/checkout",
      connectorStateDir: "/old/connector",
      repositoryUrl: repoURL,
      repositoryIdentity: "owned-project",
      revision: "owned-revision",
      preserveWorkspace: true,
      actorTemplatePath: ".kabiro/actor-template.json",
      controlUrl: "wss://kabiro.test/internal/runtime-connector",
      environmentVersion: 7,
      channels: [{ name: "ide", kind: "ide", target: "", healthPath: "" }],
      processes: [{ name: "app", command: ["/bin/sh", "-c", "start-app"] }],
    },
    source: {
      workspaceId: "owned-workspace",
      projectId: "owned-project",
      revision: "owned-revision",
      repositoryUrl: repoURL,
      originUrl: repoURL,
      branch: "main",
    },
    parentToken: "parent-capability",
    childToken: "child-capability",
    kabiroCA: "-----BEGIN CERTIFICATE-----\nkabiro-public-ca\n-----END CERTIFICATE-----\n",
    entryTokens: {
      work: "work-entry-capability",
      database: "database-entry-capability",
      cache: "cache-entry-capability",
    } as Record<string, string>,
  };
  return { project, config, bootstrap };
}

type Template = ReturnType<typeof renderSubstrateTemplate>;
const req = <T>(v: T | undefined): T => {
  if (v === undefined) throw new Error("Missing fixture");
  return v;
};
const render = (f = fixture()) =>
  renderSubstrateTemplate("owned", f.config, f.bootstrap, f.project);
const ctr = (t: Template, name: string) => req(t.containers.find((c) => c.name === name));
const wireOf = (t: Template, name: string) => {
  const k = name === "kabiro-control" ? "KABIRO_SUBSTRATE_BOOTSTRAP" : "KABIRO_NATIVE_PROJECT";
  return JSON.parse(req(ctr(t, name).env.find((v) => v.name === k)).value) as Record<
    string,
    unknown
  >;
};

describe("native Actor template rendering and resources", () => {
  test("renders control/Project containers, wire payloads, token boundaries, and mounts", () => {
    const f = fixture();
    const t = render(f);
    expect([t.metadata, t.containers.map((c) => c.name)]).toEqual([
      { atespace: "owned", name: "runtime" },
      ["kabiro-control", "work", "database", "cache"],
    ]);
    expect(ctr(t, "kabiro-control")).toMatchObject({
      image: f.config.workloadImage,
      command: ["/usr/local/bin/kabiro-runtime-connector", "native-parent"],
      wakeupProbe: { httpGet: { path: "/readyz", port: 18081 }, timeoutSeconds: 300 },
      securityContext: {
        capabilities: {
          drop: ["ALL"],
          add: ["CHOWN", "SETUID", "SETGID", "DAC_OVERRIDE", "FOWNER", "KILL"],
        },
      },
    });
    for (const p of f.project.containers) {
      const a = ctr(t, p.name);
      expect([a.image, a.command, a.securityContext, a.wakeupProbe]).toEqual([
        p.image,
        ["/opt/kabiro-tools/usr/local/bin/kabiro-runtime-connector", "native-project"],
        { capabilities: { drop: ["ALL"] } },
        p.wakeupProbe,
      ]);
      expect(a).not.toHaveProperty("args");
    }
    expect(JSON.stringify(t)).not.toMatch(/kabiro-rootless|\/home\/rootless/);

    const work = wireOf(t, "work");
    const workDir = "/workspaces/monorepo/project";
    expect(work).toEqual({
      container: "work",
      entryToken: f.bootstrap.entryTokens["work"],
      kabiroCA: f.bootstrap.kabiroCA,
      assignment: {
        ...f.bootstrap.assignment,
        workspaceFolder: workDir,
        remoteWorkspaceFolder: workDir,
        checkoutFolder: workDir,
        connectorStateDir: "/tmp/kabiro-connector",
      },
      childToken: f.bootstrap.childToken,
      preparation: {
        command: ["/bin/sh", "-ec", "printf '%s\\n' \"$MODE\"; ./prepare", "--", "two words"],
      },
    });
    expect(work["assignment"]).not.toHaveProperty("childToken");
    for (const k of "command parentToken source entryTokens".split(" "))
      expect(work).not.toHaveProperty(k);
    for (const s of [
      f.bootstrap.parentToken,
      req(f.bootstrap.entryTokens["database"]),
      req(f.bootstrap.entryTokens["cache"]),
    ])
      expect(JSON.stringify(work)).not.toContain(s);

    const { entryTokens, ...ctrlBoot } = f.bootstrap;
    const srcDir = "/var/lib/kabiro/source/project";
    expect(wireOf(t, "kabiro-control")).toEqual({
      ...ctrlBoot,
      assignment: {
        ...f.bootstrap.assignment,
        workspaceFolder: srcDir,
        remoteWorkspaceFolder: srcDir,
        checkoutFolder: srcDir,
        connectorStateDir: "/var/lib/kabiro/control",
      },
    });
    const ctrlJSON = JSON.stringify(wireOf(t, "kabiro-control"));
    expect(ctrlJSON).not.toContain("entryTokens");
    for (const tok of Object.values(entryTokens)) expect(ctrlJSON).not.toContain(tok);

    const noPrep = fixture();
    delete req(noPrep.project.containers[0]).command;
    delete req(noPrep.project.containers[0]).args;
    const npWork = wireOf(render(noPrep), "work");
    expect([npWork["preparation"], npWork["command"]]).toEqual([undefined, undefined]);

    for (const name of ["database", "cache"]) {
      const p = req(f.project.containers.find((i) => i.name === name));
      const wire = wireOf(t, name);
      expect(wire).toEqual({
        container: name,
        entryToken: f.bootstrap.entryTokens[name],
        kabiroCA: f.bootstrap.kabiroCA,
        assignment: {
          version: 1,
          runtimeAttemptId: "owned-attempt",
          generation: 3,
          controlUrl: f.bootstrap.assignment.controlUrl,
          environmentVersion: 7,
        },
        command: [...req(p.command), ...(p.args ?? [])],
      });
      const raw = JSON.stringify(wire);
      for (const s of [
        f.bootstrap.parentToken,
        f.bootstrap.childToken,
        repoURL,
        f.bootstrap.source.workspaceId,
        ...Object.entries(entryTokens)
          .filter(([c]) => c !== name)
          .map(([, v]) => v),
      ])
        expect(raw).not.toContain(s);
      expect(wire).not.toHaveProperty("preparation");
    }

    expect(t.volumes).toEqual([
      ...f.project.volumes,
      { name: "kabiro-state", durableDir: {} },
      { name: "kabiro-public", durableDir: {} },
      { name: "kabiro-skills", durableDir: {} },
      { name: "kabiro-tools", image: { reference: f.config.workloadImage } },
      {
        name: "kabiro-trust",
        systemInfo: {
          dataSources: [
            {
              trustBundle: {
                names: ["egress-mitm.ate.dev", "system-roots.ate.dev"],
                path: "trust-bundle.pem",
              },
            },
          ],
        },
      },
      {
        name: "kabiro-identity",
        systemInfo: {
          dataSources: [
            { actorMetadata: { items: [{ field: "ACTOR_METADATA_FIELD_UID", path: "uid" }] } },
          ],
        },
      },
    ]);
    for (const a of t.containers) {
      for (const m of [
        { name: "kabiro-public", mountPath: "/run/kabiro-public" },
        { name: "kabiro-trust", mountPath: "/run/ate/egress-trust-bundle" },
        { name: "kabiro-identity", mountPath: "/run/ate/identity" },
      ])
        expect(a.volumeMounts).toContainEqual(m);
      expect(new Set(a.volumeMounts.map((m) => m.name)).size).toBe(a.volumeMounts.length);
      if (a.name === "kabiro-control") {
        expect(a.volumeMounts).toContainEqual({
          name: "kabiro-state",
          mountPath: "/var/lib/kabiro/control",
        });
        expect(a.volumeMounts).toContainEqual({
          name: "kabiro-skills",
          mountPath: "/var/lib/kabiro/skills",
        });
        continue;
      }
      for (const m of req(f.project.containers.find((c) => c.name === a.name)).volumeMounts ?? [])
        expect(a.volumeMounts).toContainEqual(m);
      expect(a.volumeMounts).toContainEqual({
        name: "kabiro-tools",
        mountPath: "/opt/kabiro-tools",
      });
      expect(
        a.volumeMounts.some((m) => m.name === "kabiro-state" || m.mountPath.includes("/control")),
      ).toBe(false);
      expect(a.env.some((e) => e.name === "KABIRO_SUBSTRATE_BOOTSTRAP")).toBe(false);
      if (a.name === "work")
        expect(a.volumeMounts).toContainEqual({
          name: "kabiro-skills",
          mountPath: "/run/kabiro-skills",
        });
      else
        expect(
          a.volumeMounts.some((m) => ["kabiro-skills", "source", "work-cache"].includes(m.name)),
        ).toBe(false);
    }
    const pubVol = JSON.stringify(t.volumes.find((v) => v.name === "kabiro-public"));
    for (const tok of [
      f.bootstrap.parentToken,
      f.bootstrap.childToken,
      ...Object.values(entryTokens),
    ])
      expect(pubVol).not.toContain(tok);
  });

  test("preserves literal env, trust path, snapshots/resources, and determinism on frozen inputs", () => {
    for (const mp of ["/workspaces/monorepo", "/checkout", "/project"]) {
      const f = fixture();
      req(req(f.project.containers[0]).volumeMounts?.[0]).mountPath = mp;
      const t = render(f);
      expect(ctr(t, "work").volumeMounts).toContainEqual({ name: "source", mountPath: mp });
      expect(wireOf(t, "work")["assignment"]).toMatchObject({
        workspaceFolder: `${mp}/project`,
        remoteWorkspaceFolder: `${mp}/project`,
      });
      expect(ctr(t, "kabiro-control").volumeMounts).toContainEqual({
        name: "source",
        mountPath: "/var/lib/kabiro/source",
      });
      expect(t.volumes.filter((v) => v.name === "source")).toEqual([
        { name: "source", durableDir: {} },
      ]);
    }

    const fe = fixture();
    for (const p of fe.project.containers)
      p.env = [
        ...(p.env ?? []),
        { name: "KABIRO_NATIVE_PROJECT", value: "not-an-entry-capability" },
        ...["SSL_CERT_FILE", "GIT_SSL_CAINFO", "NODE_EXTRA_CA_CERTS"].map((name) => ({
          name,
          value: "/tmp/project-ca.pem",
        })),
      ];
    const te = render(fe);
    for (const p of fe.project.containers) {
      const a = ctr(te, p.name);
      for (const lit of req(p.env).slice(0, -4)) expect(a.env).toContainEqual(lit);
      for (const name of ["SSL_CERT_FILE", "GIT_SSL_CAINFO", "NODE_EXTRA_CA_CERTS"])
        expect(a.env.filter((v) => v.name === name)).toEqual([
          { name, value: "/run/kabiro-public/trust.pem" },
        ]);
      expect(a.env.filter((v) => v.name === "NODE_USE_ENV_PROXY")).toEqual([
        { name: "NODE_USE_ENV_PROXY", value: "1" },
      ]);
      expect(a.env.filter((v) => v.name === "KABIRO_NATIVE_PROJECT")).toHaveLength(1);
      expect(JSON.stringify(a)).not.toContain("/tmp/project-ca.pem");
      expect(wireOf(te, p.name)).not.toHaveProperty("caFile");
    }

    const f = fixture();
    const def = render(f);
    expect([
      def.resources.limits,
      def.workerSelector,
      def.snapshotConfig,
      substrateResourceReservation({}),
    ]).toEqual([
      { cpuMillicores: "1500", memoryBytes: "1073741824" },
      { matchLabels: f.config.workerSelector },
      {
        preferredFidelity: "SNAPSHOT_FIDELITY_MEMORY",
        goldenSnapshotConfig: { mode: "GOLDEN_SNAPSHOT_MODE_DISABLED" },
      },
      { cpuMilli: 1500, memoryMiB: 1024 },
    ]);
    const customLim = renderSubstrateTemplate(
      "owned",
      { ...f.config, resources: { cpuMilli: 2500, memoryMiB: 4096 } },
      f.bootstrap,
      f.project,
    ).resources.limits;
    const defLim = renderSubstrateTemplate(
      "owned",
      { ...f.config, resources: { cpuMilli: 2000, memoryMiB: 4096 } },
      nativeProjectBootstrap(),
      nativeProjectDefinition,
    ).resources.limits;
    expect([customLim, defLim]).toEqual([
      { cpuMillicores: "2500", memoryBytes: "4294967296" },
      { cpuMillicores: "2000", memoryBytes: "4294967296" },
    ]);
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        substrateResourceReservation({ resources: { cpuMilli: bad, memoryMiB: 4096 } }),
      ).toThrow();
      expect(() =>
        substrateResourceReservation({ resources: { cpuMilli: 2000, memoryMiB: bad } }),
      ).toThrow();
    }
    for (const pf of ["SNAPSHOT_FIDELITY_MEMORY", "SNAPSHOT_FIDELITY_ROOTFS"] as const) {
      const fs = fixture();
      fs.project = parseSubstrateProjectTemplate(
        JSON.stringify({ ...fs.project, snapshotConfig: { preferredFidelity: pf } }),
      );
      const before = structuredClone(fs);
      expect(render(fs)).toStrictEqual({
        ...def,
        snapshotConfig: {
          preferredFidelity: pf,
          goldenSnapshotConfig: { mode: "GOLDEN_SNAPSHOT_MODE_DISABLED" },
        },
      });
      expect(fs).toStrictEqual(before);
    }
    const fg = fixture();
    fg.project = parseSubstrateProjectTemplate(
      JSON.stringify({
        ...fg.project,
        snapshotConfig: {
          preferredFidelity: "SNAPSHOT_FIDELITY_MEMORY",
          goldenSnapshotMode: "GOLDEN_SNAPSHOT_MODE_ENABLED",
        },
      }),
    );
    const tg = renderSubstrateTemplate(
      "kabiro",
      fg.config,
      fg.bootstrap,
      fg.project,
      "runtime-0123456789abcdef0123456789abcdef",
    );
    expect([tg.metadata, tg.snapshotConfig]).toEqual([
      { atespace: "kabiro", name: "runtime-0123456789abcdef0123456789abcdef" },
      {
        preferredFidelity: "SNAPSHOT_FIDELITY_MEMORY",
        goldenSnapshotConfig: { mode: "GOLDEN_SNAPSHOT_MODE_ENABLED" },
      },
    ]);

    const ff = fixture();
    const before = structuredClone(ff);
    const freeze = (v: unknown) => {
      if (v && typeof v === "object") {
        for (const c of Object.values(v)) freeze(c);
        Object.freeze(v);
      }
    };
    freeze(ff);
    const first = render(ff);
    expect(first).toEqual(render(ff));
    first.workerSelector.matchLabels["kubernetes.io/arch"] = "changed";
    req(ctr(first, "work").env.find((e) => e.name === "MODE")).value = "changed";
    req(ctr(first, "work").volumeMounts[0]).mountPath = "/changed";
    req(ctr(first, "database").wakeupProbe).httpGet.path = "/changed";
    const src = req(first.volumes.find((v) => v.name === "source"));
    if (!("durableDir" in src)) throw new Error("Missing durableDir");
    Object.assign(src.durableDir, { changed: true });
    req(ctr(first, "work").volumeMounts.find((m) => m.name === "kabiro-public")).mountPath =
      "/changed";
    expect(ctr(first, "cache").volumeMounts).toContainEqual({
      name: "kabiro-public",
      mountPath: "/run/kabiro-public",
    });
    expect(ff).toEqual(before);
    expect(render(ff)).not.toEqual(first);
  });

  test("fails closed on missing tokens, reserved volumes, shadowing mounts, and private CA keys", () => {
    for (const name of ["work", "database", "cache"]) {
      const f = fixture();
      delete f.bootstrap.entryTokens[name];
      expect(() => render(f)).toThrow(`Native Project entry token is missing: ${name}`);
      f.bootstrap.entryTokens[name] = "";
      expect(() => render(f)).toThrow(`Native Project entry token is missing: ${name}`);
    }
    for (const name of ["kabiro-state", "kabiro-public", "kabiro-skills"]) {
      const f = fixture();
      f.project.volumes.push({ name, durableDir: {} });
      expect(() => render(f)).toThrow("belong to Kabiro control");
    }
    for (const mp of "/opt/kabiro-tools /opt/kabiro-tools/usr /run/kabiro-public /run/kabiro-public/trust.pem /run/kabiro-skills /run/kabiro-skills/admitted".split(
      " ",
    )) {
      const f = fixture();
      req(req(f.project.containers[0]).volumeMounts?.[0]).mountPath = mp;
      expect(() => render(f)).toThrow("must not overlap Kabiro");
    }

    const dir = mkdtempSync(join(tmpdir(), "kabiro-template-trust-"));
    const prev = process.env["KABIRO_REGISTRY_CA_FILE"];
    const ca = substrateBootstrapCA;
    try {
      const kabiroCA = "\n-----BEGIN CERTIFICATE-----\nkabiro-ca\n-----END CERTIFICATE-----\n\n";
      const regCA = "-----BEGIN CERTIFICATE-----\nregistry-ca\n-----END CERTIFICATE-----\n";
      const kFile = join(dir, "kabiro.pem");
      const rFile = join(dir, "registry.pem");
      writeFileSync(kFile, kabiroCA);
      writeFileSync(rFile, kabiroCA.trim());
      for (const file of [undefined, "/etc/ssl/certs/ca-certificates.crt", kFile, rFile]) {
        if (file === undefined) delete process.env["KABIRO_REGISTRY_CA_FILE"];
        else process.env["KABIRO_REGISTRY_CA_FILE"] = file;
        expect(ca(kFile)).toBe(kabiroCA);
      }
      process.env["KABIRO_REGISTRY_CA_FILE"] = rFile;
      writeFileSync(rFile, regCA);
      expect(ca(kFile)).toBe(`${kabiroCA.trimEnd()}\n${regCA}`);
      for (const kind of [
        "PRIVATE KEY",
        "RSA PRIVATE KEY",
        "EC PRIVATE KEY",
        "ENCRYPTED PRIVATE KEY",
        "OPENSSH PRIVATE KEY",
      ]) {
        writeFileSync(rFile, `${regCA}-----BEGIN ${kind}-----\nnot-public`);
        expect(() => ca(kFile)).toThrow("public certificates only");
      }
      writeFileSync(rFile, "not a certificate");
      expect(() => ca(kFile)).toThrow("public certificates only");
      process.env["KABIRO_REGISTRY_CA_FILE"] = join(dir, "missing.pem");
      expect(() => ca(kFile)).toThrow();
      delete process.env["KABIRO_REGISTRY_CA_FILE"];
      expect(ca(undefined)).toBe("");
      process.env["KABIRO_REGISTRY_CA_FILE"] = rFile;
      writeFileSync(rFile, regCA);
      expect(ca(undefined)).toBe(regCA);
      delete process.env["KABIRO_REGISTRY_CA_FILE"];
      writeFileSync(kFile, `${kabiroCA}-----BEGIN PRIVATE KEY-----\nnot-public`);
      expect(() => ca(kFile)).toThrow("public certificates only");
    } finally {
      if (prev === undefined) delete process.env["KABIRO_REGISTRY_CA_FILE"];
      else process.env["KABIRO_REGISTRY_CA_FILE"] = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("native Browser template and desktop VNC handler", () => {
  const bIn = () => ({
    atespace: `fa-${"a".repeat(32)}`,
    image: img("browser", "b"),
    workerSelector: { "kabiro.dev/deployment": "owned" },
    runtimeAttemptId: crypto.randomUUID(),
    generation: 1,
    sessionId: crypto.randomUUID(),
    turnId: crypto.randomUUID(),
    agentSessionId: "ses_owned",
    ownerId: "c".repeat(64),
    token: "d".repeat(64),
    apps: [{ name: "app", kind: "app" as const, target: "http://127.0.0.1:3000" }],
  });

  test("renders isolated Browser Actor and refuses unadmitted targets, mutable images, and duplicates", () => {
    const rb = renderSubstrateBrowserTemplate;
    const admitted = bIn();
    const before = structuredClone(admitted);
    const t = rb(admitted);
    const c0 = t.containers[0];
    expect([
      t.metadata,
      admitted,
      t.containers.length,
      c0?.command,
      c0?.image,
      t.volumes.map((v) => v.name),
    ]).toEqual([
      { atespace: admitted.atespace, name: `browser-${admitted.sessionId.replaceAll("-", "")}` },
      before,
      1,
      ["/usr/local/bin/kabiro-native-browser"],
      admitted.image,
      ["identity"],
    ]);
    expect(JSON.stringify(t)).not.toMatch(
      /docker|devcontainer|workspace|"source"|podCertificate|credentialFile|modelToken|router-ca/,
    );
    expect([
      c0?.securityContext.capabilities,
      t.resources.limits,
      t.snapshotConfig.goldenSnapshotConfig.mode,
      c0?.wakeupProbe.httpGet.port,
    ]).toEqual([
      { drop: ["ALL"], add: ["SETUID", "SETGID", "CHOWN", "KILL", "NET_BIND_SERVICE"] },
      { cpuMillicores: "1500", memoryBytes: String(1536 * 1024 ** 2) },
      "GOLDEN_SNAPSHOT_MODE_DISABLED",
      80,
    ]);
    expect(
      rb({ ...admitted, resources: { cpuMilli: 3000, memoryMiB: 3072 } }).resources.limits,
    ).toEqual({
      cpuMillicores: "3000",
      memoryBytes: String(3072 * 1024 ** 2),
    });

    const badTargets = (
      "https://127.0.0.1:3000 http://foreign.test:3000 http://127.0.0.1:3000/private " +
      "http://user:pass@127.0.0.1:3000 http://127.0.0.1:3000?authority=extra http://127.0.0.1:3000#extra"
    ).split(" ");
    for (const target of badTargets)
      expect(() => rb({ ...bIn(), apps: [{ name: "app", kind: "app", target }] })).toThrow(
        "unique declared local Apps",
      );
    expect(() => rb({ ...bIn(), image: "registry.test/browser:latest" })).toThrow();
    expect(() => rb({ ...admitted, apps: [...admitted.apps, ...admitted.apps] })).toThrow(
      "unique declared local Apps",
    );
  });

  test("desktop VNC handler enforces read-only QA mode and schedules preview/cold-start idle cleanup", async () => {
    const opened: Array<{ sessionId: string; readOnly: boolean }> = [];
    const sent: Uint8Array[] = [];
    const closed: string[] = [];
    const cleaned: string[] = [];
    const handler = createDesktopVncHandler(
      {
        async openVnc(sessionId, opts) {
          opened.push({ sessionId, readOnly: opts.readOnly });
          opts.onData(new Uint8Array([82, 70, 66]));
          return { send: (c) => sent.push(c), close: () => closed.push(sessionId) };
        },
        findLiveSessionForAttempt: (id) => (id === "attempt-1" ? "session-preview" : undefined),
        sessionBelongsToChange: (s, c) => s === "session-qa" && c === "change-1",
      },
      {
        idleTimeoutMs: 25,
        onPreviewIdle: (id) => {
          cleaned.push(id);
        },
      },
    );
    const makeSock = (data: DesktopVncSocketData) => {
      const rx: Uint8Array[] = [];
      let state = 1;
      const socket = {
        data,
        get readyState() {
          return state;
        },
        sendBinary: (c: Uint8Array) => {
          rx.push(c);
          return c.byteLength;
        },
        close: () => {
          state = 3;
        },
      } as unknown as ServerWebSocket<DesktopVncSocketData>;
      return { socket, rx };
    };
    expect([
      handler.hasLiveSessionForChange("session-qa", "change-1"),
      handler.hasLiveSessionForChange("session-qa", "change-other"),
      handler.hasLiveSessionForChange("session-unknown", "change-1"),
    ]).toEqual([true, false, false]);

    const qa = makeSock({
      kind: "desktop-vnc",
      mode: "qa-live",
      readOnly: false,
      userID: "u1",
      sessionId: "session-qa",
    });
    handler.open(qa.socket);
    await Bun.sleep(10);
    expect([opened[0], qa.rx[0]]).toEqual([
      { sessionId: "session-qa", readOnly: true },
      new Uint8Array([82, 70, 66]),
    ]);
    handler.close(qa.socket);
    expect(closed).toContain("session-qa");

    const prev = makeSock({
      kind: "desktop-vnc",
      mode: "preview",
      readOnly: false,
      userID: "u1",
      attemptID: "attempt-1",
    });
    handler.open(prev.socket);
    await Bun.sleep(10);
    expect([opened[1], handler.activePreviewViewers("attempt-1")]).toEqual([
      { sessionId: "session-preview", readOnly: false },
      1,
    ]);
    handler.message(prev.socket, Buffer.from([1, 2, 3]));
    expect(sent[0]).toEqual(new Uint8Array([1, 2, 3]));
    handler.close(prev.socket);
    expect(handler.activePreviewViewers("attempt-1")).toBe(0);
    await Bun.sleep(45);
    expect(cleaned).toEqual(["attempt-1"]);

    const coldCleaned: string[] = [];
    const cold = createDesktopVncHandler(
      {
        openVnc: async () => ({ send() {}, close() {} }),
        findLiveSessionForAttempt: () => undefined,
        sessionBelongsToChange: () => false,
      },
      {
        idleTimeoutMs: 20,
        ensurePreviewSession: async () => {
          await Bun.sleep(15);
          return "session-cold";
        },
        onPreviewIdle: (id) => {
          coldCleaned.push(id);
        },
      },
    );
    const early = makeSock({
      kind: "desktop-vnc",
      mode: "preview",
      readOnly: false,
      userID: "u1",
      attemptID: "attempt-cold",
    });
    cold.open(early.socket);
    early.socket.close(1000, "tab closed");
    await Bun.sleep(60);
    expect(coldCleaned).toEqual(["attempt-cold"]);
  });

  test.each([
    {
      label: "revokeUser detaches attached sockets and keeps other users intact",
      stage: "attached" as const,
      action: "revokeUser" as const,
      expectedReason: "User disabled",
    },
    {
      label: "revokeUser aborts mid-resolveSessionId without opening VNC stream",
      stage: "mid-resolve" as const,
      action: "revokeUser" as const,
      expectedReason: "Session access revoked",
    },
    {
      label: "revokeUser closes stream when revoked mid-openVnc",
      stage: "mid-open" as const,
      action: "revokeUser" as const,
      expectedReason: "Session access revoked",
    },
    {
      label: "sweep revokes unauthorized sockets using sessionID and changeId",
      stage: "attached" as const,
      action: "sweep" as const,
      expectedReason: "Session access revoked",
    },
  ])("desktop VNC handler: $label", async ({ stage, action, expectedReason }) => {
    const streamCloses: string[] = [];
    const openVncCalls: string[] = [];
    const resolveGate = Promise.withResolvers<string | undefined>();
    const openVncGate = Promise.withResolvers<void>();
    const handler = createDesktopVncHandler(
      {
        async openVnc(sessionId) {
          openVncCalls.push(sessionId);
          if (stage === "mid-open" && sessionId === "session-target") await openVncGate.promise;
          return { send() {}, close: () => streamCloses.push(sessionId) };
        },
        findLiveSessionForAttempt: (id) => {
          if (stage === "mid-resolve" && id === "attempt-target") return undefined;
          return id === "attempt-target" ? "session-target" : "session-other";
        },
        sessionBelongsToChange: () => true,
      },
      {
        idleTimeoutMs: 50,
        ensurePreviewSession: async (attemptID) =>
          attemptID === "attempt-target" ? resolveGate.promise : "session-other",
      },
    );

    const makeSock = (data: DesktopVncSocketData) => {
      let state = 1;
      const closeCalls: Array<{ code?: number; reason?: string }> = [];
      const socket = {
        data,
        get readyState() {
          return state;
        },
        sendBinary: () => 0,
        close: (code?: number, reason?: string) => {
          closeCalls.push({
            ...(code !== undefined ? { code } : {}),
            ...(reason !== undefined ? { reason } : {}),
          });
          state = 3;
          // Simulate Bun invoking close() callback synchronously/asynchronously after socket.close().
          handler.close(socket);
        },
      } as unknown as ServerWebSocket<DesktopVncSocketData>;
      return { socket, closeCalls };
    };

    const target = makeSock({
      kind: "desktop-vnc",
      mode: "preview",
      readOnly: false,
      userID: "u-revoked",
      sessionID: "sess-revoked",
      attemptID: "attempt-target",
    });
    const bystander = makeSock({
      kind: "desktop-vnc",
      mode: "preview",
      readOnly: false,
      userID: "u-keep",
      sessionID: "sess-keep",
      attemptID: "attempt-target",
    });
    const qaLive = makeSock({
      kind: "desktop-vnc",
      mode: "qa-live",
      readOnly: true,
      userID: "u-revoked",
      sessionID: "sess-revoked",
      sessionId: "session-qa",
      changeId: "change-1",
    });

    if (stage === "attached") {
      handler.open(bystander.socket);
      handler.open(target.socket);
      handler.open(qaLive.socket);
      await Bun.sleep(10);
      expect(handler.activePreviewViewers("attempt-target")).toBe(2);
    } else {
      handler.open(target.socket);
      await Bun.sleep(10);
    }

    const swept: DesktopVncSocketData[] = [];
    if (action === "revokeUser") {
      handler.revokeUser(
        "u-revoked",
        expectedReason === "Session access revoked" ? undefined : expectedReason,
      );
    } else {
      await handler.sweep(async (data) => {
        swept.push(data);
        return data.sessionID === "sess-keep";
      });
    }

    if (stage === "mid-resolve") {
      resolveGate.resolve("session-target");
      await Bun.sleep(10);
      expect(openVncCalls).toEqual([]);
      expect(handler.activePreviewViewers("attempt-target")).toBe(0);
    } else if (stage === "mid-open") {
      openVncGate.resolve();
      await Bun.sleep(10);
      expect(streamCloses).toEqual(["session-target"]);
      expect(handler.activePreviewViewers("attempt-target")).toBe(0);
    } else {
      // Idempotent if close() fires again.
      handler.close(target.socket);
      expect(handler.activePreviewViewers("attempt-target")).toBe(1);
      expect(streamCloses.filter((s) => s === "session-target")).toHaveLength(1);
      expect(streamCloses.filter((s) => s === "session-qa")).toHaveLength(1);
      expect(qaLive.closeCalls).toEqual([{ code: 1008, reason: expectedReason }]);
      expect(bystander.closeCalls).toEqual([]);
      if (action === "sweep") {
        expect(swept).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ sessionID: "sess-revoked", changeId: "change-1" }),
            expect.objectContaining({ sessionID: "sess-keep" }),
          ]),
        );
      }
      handler.close(bystander.socket);
      expect(handler.activePreviewViewers("attempt-target")).toBe(0);
    }

    expect(target.closeCalls).toEqual([{ code: 1008, reason: expectedReason }]);
  });
});
