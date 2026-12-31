{{- define "kabiro.name" -}}
{{- .Release.Name | trunc 40 | trimSuffix "-" -}}
{{- end -}}

{{- define "kabiro.labels" -}}
app.kubernetes.io/name: kabiro
app.kubernetes.io/instance: {{ .Release.Name | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service | quote }}
{{- end -}}

{{- define "kabiro.domain" -}}
{{- $domain := trim (default "" .Values.domain) -}}
{{- if $domain -}}
{{- if or (gt (len $domain) 253) (not (regexMatch "^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$" $domain)) -}}
{{- fail "domain must be a lowercase DNS hostname without scheme, port or path (for example factory.example.com or kabiro.local)" -}}
{{- end -}}
{{- range $label := splitList "." $domain -}}
{{- if gt (len $label) 63 -}}{{- fail "domain DNS labels must not exceed 63 characters" -}}{{- end -}}
{{- end -}}
{{- $domain -}}
{{- end -}}
{{- end -}}

{{- define "kabiro.publicURL" -}}
{{- $domain := include "kabiro.domain" . -}}
{{- $raw := default (ternary (printf "https://%s" $domain) "" (ne $domain "")) .Values.publicURL -}}
{{- $value := required "Set domain or publicURL to the browser-facing Kabiro origin" $raw -}}
{{- $url := urlParse $value -}}
{{- if or (not (has $url.scheme (list "http" "https"))) (not $url.host) $url.userinfo $url.query $url.fragment (and $url.path (ne $url.path "/")) -}}
{{- fail "publicURL must be an HTTP(S) origin without credentials, query or path" -}}
{{- end -}}
{{- if ne $url.scheme "https" -}}
{{- fail "Kabiro requires an HTTPS publicURL" -}}
{{- end -}}
{{- if or (regexMatch "^[0-9.]+(:[0-9]+)?$" $url.host) (hasPrefix "[" $url.host) -}}
{{- fail "Use a DNS hostname for publicURL so isolated runtime wildcard hosts can be routed" -}}
{{- end -}}
{{- trimSuffix "/" $value -}}
{{- end -}}

{{- define "kabiro.forgeURL" -}}
{{- $domain := include "kabiro.domain" . -}}
{{- $raw := default (ternary (printf "https://git.%s" $domain) "" (ne $domain "")) .Values.forgejoPublicURL -}}
{{- $value := required "Set domain or forgejoPublicURL to the browser-facing Forgejo origin" $raw -}}
{{- $url := urlParse $value -}}
{{- if or (not (has $url.scheme (list "http" "https"))) (not $url.host) $url.userinfo $url.query $url.fragment (and $url.path (ne $url.path "/")) -}}
{{- fail "forgejoPublicURL must be an HTTP(S) origin without credentials, query or path" -}}
{{- end -}}
{{- if ne $url.scheme "https" -}}
{{- fail "Native Kabiro requires an HTTPS forgejoPublicURL" -}}
{{- end -}}
{{- if or (regexMatch "^[0-9.]+(:[0-9]+)?$" $url.host) (hasPrefix "[" $url.host) (and (contains ":" $url.host) (not (hasSuffix ":443" $url.host))) -}}
{{- fail "Native forgejoPublicURL requires a DNS hostname on TLS port 443" -}}
{{- end -}}
{{- if eq (include "kabiro.publicURL" .) (trimSuffix "/" $value) -}}
{{- fail "Kabiro and Forgejo require distinct browser origins" -}}
{{- end -}}
{{- trimSuffix "/" $value -}}
{{- end -}}

{{- define "kabiro.claim" -}}
accessModes: [ReadWriteOnce]
{{- with .root.Values.storageClass }}
storageClassName: {{ . | quote }}
{{- end }}
resources:
  requests:
    storage: {{ .size | quote }}
{{- end -}}

{{- define "kabiro.image" -}}
{{- $value := required "image is required: set it to a Kabiro application image pinned by @sha256 digest" .Values.image -}}
{{- if not (regexMatch "^[a-zA-Z0-9.:/_-]+@sha256:[a-f0-9]{64}$" $value) -}}
{{- fail "Kabiro requires an image pinned by @sha256 digest" -}}
{{- end -}}
{{- $value | quote -}}
{{- end -}}

{{- define "kabiro.serviceImage" -}}
{{- $pins := mustFromJson (required "The chart must carry image-pins.json" (.root.Files.Get "image-pins.json")) -}}
{{- $image := required (printf "Missing approved %s service image" .name) (get $pins .name) -}}
{{- if not (regexMatch "^[a-zA-Z0-9.:/_-]+@sha256:[a-f0-9]{64}$" $image) -}}
{{- fail (printf "The approved %s service image must be pinned by @sha256 digest" .name) -}}
{{- end -}}
{{- $image -}}
{{- end -}}

{{- define "kabiro.edgeImage" -}}
{{- $edge := default (dict) .Values.edge -}}
{{- $override := default "" (get $edge "image") -}}
{{- if $override -}}
{{- if not (regexMatch "^[a-zA-Z0-9.:/_-]+@sha256:[a-f0-9]{64}$" $override) -}}
{{- fail "Kabiro requires edge.image pinned by @sha256 digest" -}}
{{- end -}}
{{- $override -}}
{{- else -}}
{{- include "kabiro.serviceImage" (dict "root" . "name" "edge") -}}
{{- end -}}
{{- end -}}

{{- define "kabiro.voiceImage" -}}
{{- $voice := default (dict) .Values.voice -}}
{{- $override := default "" (get $voice "image") -}}
{{- if $override -}}
{{- if not (regexMatch "^[a-zA-Z0-9.:/_-]+@sha256:[a-f0-9]{64}$" $override) -}}
{{- fail "Kabiro requires voice.image pinned by @sha256 digest" -}}
{{- end -}}
{{- $override -}}
{{- else -}}
{{- include "kabiro.serviceImage" (dict "root" . "name" "voice") -}}
{{- end -}}
{{- end -}}

{{- define "kabiro.credentialsSecret" -}}
{{- default (printf "%s-credentials" (include "kabiro.name" .)) .Values.existingSecrets.credentials -}}
{{- end -}}

{{- define "kabiro.postgresEnabled" -}}
{{- $pg := default (dict) .Values.postgres -}}
{{- if or (not (hasKey $pg "enabled")) (ne (toString (get $pg "enabled")) "false") -}}true{{- end -}}
{{- end -}}

{{- define "kabiro.objectStorageEnabled" -}}
{{- $os := default (dict) .Values.objectStorage -}}
{{- if or (not (hasKey $os "enabled")) (ne (toString (get $os "enabled")) "false") -}}true{{- end -}}
{{- end -}}

{{- define "kabiro.objectsSecret" -}}
{{- if not (include "kabiro.objectStorageEnabled" .) -}}
{{- $ext := default (dict) .Values.externalObjectStorage -}}
{{- required "Set externalObjectStorage.existingSecret when objectStorage.enabled is false" (get $ext "existingSecret") -}}
{{- else -}}
{{- default (printf "%s-objects" (include "kabiro.name" .)) .Values.existingSecrets.objects -}}
{{- end -}}
{{- end -}}

{{- define "kabiro.nodeSelector" -}}
kubernetes.io/os: linux
{{- with .Values.nodeSelector }}
{{ toYaml . }}
{{- end }}
{{- end -}}

{{- define "kabiro.tolerations" -}}
{{- with .Values.tolerations }}
tolerations:
{{ toYaml . | indent 2 }}
{{- end }}
{{- end -}}

{{- define "kabiro.openbaoTLSSecret" -}}
{{- default (printf "%s-openbao-tls" (include "kabiro.name" .)) .Values.existingSecrets.openbaoTLS -}}
{{- end -}}

{{- define "kabiro.edgeEnabled" -}}
{{- $edge := default (dict) .Values.edge -}}
{{- if or (not (hasKey $edge "enabled")) (ne (toString (get $edge "enabled")) "false") -}}true{{- end -}}
{{- end -}}

{{- define "kabiro.sshEnabled" -}}
{{- $ssh := default (dict) .Values.ssh -}}
{{- if or (not (hasKey $ssh "enabled")) (ne (toString (get $ssh "enabled")) "false") -}}true{{- end -}}
{{- end -}}

{{- define "kabiro.tlsMode" -}}
{{- $tls := default (dict) .Values.tls -}}
{{- $mode := default "local" (get $tls "mode") -}}
{{- if not (has $mode (list "local" "acme" "secret")) -}}
{{- fail "tls.mode must be one of: local, acme, secret" -}}
{{- end -}}
{{- if include "kabiro.edgeEnabled" . -}}
{{- if eq $mode "acme" -}}
{{- $acme := default (dict) (get $tls "acme") -}}
{{- $_ := required "tls.acme.email is required when tls.mode is acme" (get $acme "email") -}}
{{- $_ := required "tls.acme.dnsProvider is required when tls.mode is acme" (get $acme "dnsProvider") -}}
{{- else if eq $mode "secret" -}}
{{- $_ := required "tls.secretName is required when tls.mode is secret" (get $tls "secretName") -}}
{{- end -}}
{{- end -}}
{{- $mode -}}
{{- end -}}

{{- /* Installation-owned CA + leaf certificate generated when built-in edge uses tls.mode=local. */ -}}
{{- define "kabiro.managedIngressTLS" -}}
{{- if and (include "kabiro.edgeEnabled" .) (eq (include "kabiro.tlsMode" .) "local") -}}true{{- end -}}
{{- end -}}

{{- /*
Cluster-internal Actor TLS edge (*.svc.cluster.local). Auto-enabled for *.localhost browser
domains (where RFC 6761 forces libcurl/git and Bun fetch to 127.0.0.1) or when opted in via
edge.internalActorTLS=true so Actor control and Git traffic stay inside the cluster.
*/ -}}
{{- define "kabiro.internalActorEdge" -}}
{{- if include "kabiro.edgeEnabled" . -}}
{{- $edge := default (dict) .Values.edge -}}
{{- $kabiroHost := regexReplaceAll ":[0-9]+$" (urlParse (include "kabiro.publicURL" .)).host "" -}}
{{- if or (eq (toString (get $edge "internalActorTLS")) "true") (eq $kabiroHost "localhost") (hasSuffix ".localhost" $kabiroHost) -}}true{{- end -}}
{{- end -}}
{{- end -}}

{{- define "kabiro.actorEdgeHost" -}}
{{- printf "%s-edge.%s.svc.cluster.local" (include "kabiro.name" .) .Release.Namespace -}}
{{- end -}}

{{- define "kabiro.actorGitHost" -}}
{{- printf "%s-git-edge.%s.svc.cluster.local" (include "kabiro.name" .) .Release.Namespace -}}
{{- end -}}

{{- /* All native-configuration consumers must use the same public trust projection. */ -}}
{{- define "kabiro.substrateConfigurationVolume" -}}
{{- $actorEdge := include "kabiro.internalActorEdge" . -}}
{{- $managedTLS := include "kabiro.managedIngressTLS" . -}}
{{- $acme := and (include "kabiro.edgeEnabled" .) (eq (include "kabiro.tlsMode" .) "acme") -}}
{{- if and $acme (not $actorEdge) -}}
secret:
  secretName: {{ .Values.substrate.workspaceConfigurationSecret | quote }}
  items: [{key: configuration.json, path: configuration.json}]
{{- else -}}
projected:
  sources:
    - secret:
        name: {{ .Values.substrate.workspaceConfigurationSecret | quote }}
        items: [{key: configuration.json, path: configuration.json}]
    {{- if $managedTLS }}
    - secret:
        name: {{ include "kabiro.name" . }}-ingress-ca
        items: [{key: ca.crt, path: kabiro-ca.pem}]
    {{- else if not $acme }}
    - secret:
        name: {{ .Values.substrate.workspaceConfigurationSecret | quote }}
        items: [{key: kabiro-ca.pem, path: kabiro-ca.pem}]
        optional: true
    {{- end }}
    {{- if $actorEdge }}
    - secret:
        name: {{ include "kabiro.name" . }}-actor-edge-tls
        items: [{key: ca.crt, path: kabiro-actor-ca.pem}]
    {{- end }}
{{- end -}}
{{- end -}}

{{- define "kabiro.previewHost" -}}
{{- $kabiro := regexReplaceAll ":[0-9]+$" (urlParse (include "kabiro.publicURL" .)).host "" -}}
{{- $custom := trim (default "" .Values.previewDomain) -}}
{{- if $custom -}}
{{- $host := trimPrefix "*." (trimSuffix "." (lower $custom)) -}}
{{- if or (gt (len $host) 253) (not (regexMatch "^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$" $host)) -}}
{{- fail "previewDomain must be a lowercase DNS hostname without scheme or path (e.g. kabiro-preview.example.com)" -}}
{{- end -}}
{{- range $label := splitList "." $host -}}
{{- if gt (len $label) 63 -}}{{- fail "previewDomain DNS labels must not exceed 63 characters" -}}{{- end -}}
{{- end -}}
{{- $host -}}
{{- else -}}
{{- printf "runtime.%s" $kabiro -}}
{{- end -}}
{{- end -}}

{{- define "kabiro.ingressHosts" -}}
{{- $kabiro := regexReplaceAll ":[0-9]+$" (urlParse (include "kabiro.publicURL" .)).host "" -}}
{{- $forge := regexReplaceAll ":[0-9]+$" (urlParse (include "kabiro.forgeURL" .)).host "" -}}
{{- $preview := include "kabiro.previewHost" . -}}
{{- if eq $kabiro $forge -}}
{{- fail "Managed Ingress TLS requires distinct Kabiro and Forgejo DNS hostnames" -}}
{{- end -}}
{{- $hosts := list $kabiro $forge (printf "*.%s" $preview) -}}
{{- range $host := $hosts -}}
{{- if or (gt (len $host) 253) (not (regexMatch "^(\\*\\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$" $host)) -}}
{{- fail "Managed Ingress TLS requires lowercase DNS hostnames" -}}
{{- end -}}
{{- range $label := splitList "." (trimPrefix "*." $host) -}}
{{- if gt (len $label) 63 -}}{{- fail "Managed Ingress TLS DNS labels must not exceed 63 characters" -}}{{- end -}}
{{- end -}}
{{- end -}}
{{- toJson $hosts -}}
{{- end -}}

{{- /*
Generate once per render. The CA and leaf are separate retained Secrets; an online upgrade preserves
them. Missing or foreign identities refuse an upgrade instead of invalidating frozen Actor trust.
*/ -}}
{{- define "kabiro.ingressIdentity" -}}
{{- if not (hasKey . "_kabiroIngressIdentity") -}}
{{- $name := include "kabiro.name" . -}}
{{- $ca := lookup "v1" "Secret" .Release.Namespace (printf "%s-ingress-ca" $name) -}}
{{- $leaf := lookup "v1" "Secret" .Release.Namespace (printf "%s-ingress-tls" $name) -}}
{{- $hosts := include "kabiro.ingressHosts" . -}}
{{- if or (ne (empty $ca) (empty $leaf)) (and .Release.IsUpgrade (not $ca)) -}}
{{- fail "The retained managed Ingress TLS identity is missing. Restore its original Secrets; refusing to replace Kabiro trust." -}}
{{- end -}}
{{- range $previous := list $ca $leaf -}}
{{- if $previous -}}
{{- if or (ne (dig "metadata" "labels" "app.kubernetes.io/instance" "" $previous) $.Release.Name) (ne (dig "metadata" "labels" "app.kubernetes.io/component" "" $previous) "ingress-tls") (ne (dig "metadata" "annotations" "kabiro.dev/tls-hosts" "" $previous) $hosts) -}}
{{- fail "The retained managed Ingress TLS owner or hostnames changed; existing trust was not adopted." -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- $identity := dict -}}
{{- if $ca -}}
{{- $_ := set $identity "ca" (dict "crt" (required "Retained Ingress CA certificate is missing" (index $ca.data "ca.crt")) "key" (required "Retained Ingress CA key is missing" (index $ca.data "ca.key"))) -}}
{{- if ne (index $ca.data "ca.crt") (index $leaf.data "ca.crt") -}}{{- fail "Retained Ingress leaf trust differs from its CA" -}}{{- end -}}
{{- $_ := set $identity "leaf" (dict "crt" (required "Retained Ingress certificate is missing" (index $leaf.data "tls.crt")) "key" (required "Retained Ingress key is missing" (index $leaf.data "tls.key"))) -}}
{{- else -}}
{{- $generatedCA := genCA (printf "%s.%s Kabiro Ingress CA" $name .Release.Namespace) 3650 -}}
{{- $generatedLeaf := genSignedCert (first (fromJsonArray $hosts)) nil (fromJsonArray $hosts) 825 $generatedCA -}}
{{- $_ := set $identity "ca" (dict "crt" ($generatedCA.Cert | b64enc) "key" ($generatedCA.Key | b64enc)) -}}
{{- $_ := set $identity "leaf" (dict "crt" ($generatedLeaf.Cert | b64enc) "key" ($generatedLeaf.Key | b64enc)) -}}
{{- end -}}
{{- $_ := set . "_kabiroIngressIdentity" $identity -}}
{{- end -}}
{{- toJson (get . "_kabiroIngressIdentity") -}}
{{- end -}}

{{- /*
Retained single-Secret self-signed CA + leaf certificate. Online upgrades keep the live Secret;
missing or foreign identities refuse upgrade instead of replacing trust.
*/ -}}
{{- define "kabiro.retainedTLSSecret" -}}
{{- $root := .root -}}
{{- $prev := lookup "v1" "Secret" $root.Release.Namespace .name -}}
{{- if and $root.Release.IsUpgrade (not $prev) -}}
{{- fail (printf "The retained %s TLS identity is missing. Restore its original Secret; refusing certificate replacement during upgrade." .label) -}}
{{- end -}}
{{- $hostsJSON := "" -}}
{{- if .trackHosts -}}{{- $hostsJSON = toJson .dnsNames -}}{{- end -}}
{{- if and $prev .component -}}
{{- if or (ne (dig "metadata" "labels" "app.kubernetes.io/instance" "" $prev) $root.Release.Name) (ne (dig "metadata" "labels" "app.kubernetes.io/component" "" $prev) .component) (and $hostsJSON (ne (dig "metadata" "annotations" "kabiro.dev/tls-hosts" "" $prev) $hostsJSON)) -}}
{{- fail (printf "The retained %s TLS owner or hostnames changed; existing trust was not adopted." .label) -}}
{{- end -}}
{{- end -}}
apiVersion: v1
kind: Secret
metadata:
  name: {{ .name }}
  labels:
    {{- include "kabiro.labels" $root | nindent 4 }}
    {{- with .component }}
    app.kubernetes.io/component: {{ . }}
    {{- end }}
  annotations:
    helm.sh/resource-policy: keep
    {{- if $hostsJSON }}
    kabiro.dev/tls-hosts: {{ $hostsJSON | quote }}
    {{- end }}
type: Opaque
{{- if .immutable }}
immutable: true
{{- end }}
data:
  {{- if $prev }}
  ca.crt: {{ required (printf "Retained %s CA is missing" .label) (index $prev.data "ca.crt") | quote }}
  tls.crt: {{ required (printf "Retained %s certificate is missing" .label) (index $prev.data "tls.crt") | quote }}
  tls.key: {{ required (printf "Retained %s key is missing" .label) (index $prev.data "tls.key") | quote }}
  {{- else }}
  {{- $ca := genCA .caCN 3650 }}
  {{- $cert := genSignedCert .cn (default (list) .ips) .dnsNames 3650 $ca }}
  ca.crt: {{ $ca.Cert | b64enc | quote }}
  tls.crt: {{ $cert.Cert | b64enc | quote }}
  tls.key: {{ $cert.Key | b64enc | quote }}
  {{- end }}
{{- end -}}

{{- /*
Pod-template checksum for Secrets the operator owns. It is empty when the chart generates the
Secret (generated values never change) and reads the live Secret through lookup, which
returns nothing under helm template; existingSecrets.revision covers that renderer.
*/ -}}
{{- define "kabiro.existingSecretChecksum" -}}
{{- $root := .root -}}
{{- $parts := list -}}
{{- range $name := .names -}}
{{- if $name -}}
{{- $secret := lookup "v1" "Secret" $root.Release.Namespace $name -}}
{{- $parts = append $parts (printf "%s=%s" $name (toJson (default (dict) (get $secret "data")))) -}}
{{- end -}}
{{- end -}}
{{- if $parts -}}
{{- append $parts (toString $root.Values.existingSecrets.revision) | join "\n" | sha256sum -}}
{{- end -}}
{{- end -}}

{{- /* Restricted container defaults shared by every chart workload. */ -}}
{{- define "kabiro.containerSecurity" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities: {drop: [ALL]}
seccompProfile: {type: RuntimeDefault}
{{- end -}}

{{- /*
Fresh chart-managed volumes start root-owned. A short root init container hands
them to the service user; it needs only chown and traversal capabilities.
*/ -}}
{{- define "kabiro.ownVolume" -}}
- name: own-data
  image: {{ .image }}
  command:
    - sh
    - -c
    - find {{ .path }} \( ! -user {{ .uid }} -o ! -group {{ .gid }} \) -exec chown {{ .uid }}:{{ .gid }} {} \;
  securityContext:
    runAsUser: 0
    runAsNonRoot: false
    allowPrivilegeEscalation: false
    readOnlyRootFilesystem: true
    capabilities: {drop: [ALL], add: [CHOWN, DAC_OVERRIDE, FOWNER]}
    seccompProfile: {type: RuntimeDefault}
  resources:
    requests: {cpu: 10m, memory: 16Mi}
    limits: {cpu: 250m, memory: 64Mi}
  volumeMounts:
    - {name: data, mountPath: {{ .path }}}
{{- end -}}
