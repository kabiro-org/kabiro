{{- define "kabiro.name" -}}
{{- .Release.Name | trunc 40 | trimSuffix "-" -}}
{{- end -}}

{{- define "kabiro.labels" -}}
app.kubernetes.io/name: kabiro
app.kubernetes.io/instance: {{ .Release.Name | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service | quote }}
{{- end -}}

{{- define "kabiro.publicURL" -}}
{{- $value := required "Set publicURL to the browser-facing Factory origin" .Values.publicURL -}}
{{- $url := urlParse $value -}}
{{- if or (not (has $url.scheme (list "http" "https"))) (not $url.host) $url.userinfo $url.query $url.fragment (and $url.path (ne $url.path "/")) -}}
{{- fail "publicURL must be an HTTP(S) origin without credentials, query or path" -}}
{{- end -}}
{{- if and (not .Values.development) (ne $url.scheme "https") -}}
{{- fail "Non-development Factory requires an HTTPS publicURL" -}}
{{- end -}}
{{- if and (not .Values.development) (or (regexMatch "^[0-9.]+(:[0-9]+)?$" $url.host) (hasPrefix "[" $url.host)) -}}
{{- fail "Use a DNS hostname for publicURL so isolated runtime wildcard hosts can be routed" -}}
{{- end -}}
{{- if and .Values.development (not (regexMatch "^(localhost|127\\.0\\.0\\.1|\\[::1\\])(:[0-9]+)?$" $url.host)) -}}
{{- fail "development is limited to a loopback publicURL" -}}
{{- end -}}
{{- trimSuffix "/" $value -}}
{{- end -}}

{{- define "kabiro.forgeURL" -}}
{{- $value := required "Set forgejoPublicURL to the browser-facing Forgejo origin" .Values.forgejoPublicURL -}}
{{- $url := urlParse $value -}}
{{- if or (not (has $url.scheme (list "http" "https"))) (not $url.host) $url.userinfo $url.query $url.fragment (and $url.path (ne $url.path "/")) -}}
{{- fail "forgejoPublicURL must be an HTTP(S) origin without credentials, query or path" -}}
{{- end -}}
{{- if ne $url.scheme "https" -}}
{{- fail "Native Factory requires an HTTPS forgejoPublicURL" -}}
{{- end -}}
{{- if or (regexMatch "^[0-9.]+(:[0-9]+)?$" $url.host) (hasPrefix "[" $url.host) (and (contains ":" $url.host) (not (hasSuffix ":443" $url.host))) -}}
{{- fail "Native forgejoPublicURL requires a DNS hostname on TLS port 443" -}}
{{- end -}}
{{- if eq (trimSuffix "/" .Values.publicURL) (trimSuffix "/" $value) -}}
{{- fail "Factory and Forgejo require distinct browser origins" -}}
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

{{- define "kabiro.zeroBrowserURL" -}}
{{- $factory := include "kabiro.publicURL" . -}}
{{- if .Values.development -}}
{{- $value := required "Set developmentZeroURL to the separate loopback planning-cache listener" .Values.developmentZeroURL -}}
{{- $url := urlParse $value -}}
{{- $public := urlParse $factory -}}
{{- if or (ne $url.scheme $public.scheme) $url.userinfo $url.query $url.fragment (and $url.path (ne $url.path "/")) (ne (regexReplaceAll ":[0-9]+$" $url.host "") (regexReplaceAll ":[0-9]+$" $public.host "")) -}}
{{- fail "developmentZeroURL must use the same loopback hostname and scheme as publicURL, without a path or credentials, so session cookies are forwarded" -}}
{{- end -}}
{{- if or (eq $url.host $public.host) (eq (trimSuffix "/" $value) (trimSuffix "/" .Values.forgejoPublicURL)) -}}
{{- fail "developmentZeroURL requires its own forwarded port" -}}
{{- end -}}
{{- printf "%s/zero" (trimSuffix "/" $value) -}}
{{- else -}}
{{- if .Values.developmentZeroURL -}}
{{- fail "developmentZeroURL is only for local port-forwarding; public planning traffic uses publicURL/zero" -}}
{{- end -}}
{{- printf "%s/zero" $factory -}}
{{- end -}}
{{- end -}}

{{- define "kabiro.image" -}}
{{- $value := required "image is required: set it to the Factory application image reference (an @sha256 digest outside local acceptance)" .Values.image -}}
{{- if and (not .Values.development) (not (regexMatch "^[a-zA-Z0-9.:/_-]+@sha256:[a-f0-9]{64}$" $value)) -}}
{{- fail "Non-development Factory requires an image pinned by @sha256 digest" -}}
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

{{- /* An explicit operator certificate opts out of installation-owned issuance. */ -}}
{{- define "kabiro.managedIngressTLS" -}}
{{- if and .Values.ingress.enabled (not .Values.ingress.tlsSecret) -}}true{{- end -}}
{{- end -}}

{{- /* All native-configuration consumers must use the same public trust projection. */ -}}
{{- define "kabiro.substrateConfigurationVolume" -}}
{{- if include "kabiro.managedIngressTLS" . -}}
projected:
  sources:
    - secret:
        name: {{ .Values.substrate.workspaceConfigurationSecret | quote }}
        items: [{key: configuration.json, path: configuration.json}]
    - secret:
        name: {{ include "kabiro.name" . }}-ingress-ca
        items: [{key: ca.crt, path: kabiro-ca.pem}]
{{- else -}}
secret:
  secretName: {{ .Values.substrate.workspaceConfigurationSecret | quote }}
  items: [{key: configuration.json, path: configuration.json}, {key: kabiro-ca.pem, path: kabiro-ca.pem}]
{{- end -}}
{{- end -}}

{{- define "kabiro.ingressHosts" -}}
{{- $factory := regexReplaceAll ":[0-9]+$" (urlParse (include "kabiro.publicURL" .)).host "" -}}
{{- $forge := regexReplaceAll ":[0-9]+$" (urlParse (include "kabiro.forgeURL" .)).host "" -}}
{{- if eq $factory $forge -}}
{{- fail "Managed Ingress TLS requires distinct Factory and Forgejo DNS hostnames" -}}
{{- end -}}
{{- $hosts := list $factory $forge (printf "*.runtime.%s" $factory) -}}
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
Generate once per render. The CA and leaf are separate retained Secrets; only the issuer init
container and renewal Job mount the CA-key Secret. An online upgrade preserves the latest leaf.
Missing or foreign identities refuse an upgrade instead of invalidating frozen Actor trust.
*/ -}}
{{- define "kabiro.ingressIdentity" -}}
{{- if not (hasKey . "_factoryIngressIdentity") -}}
{{- $name := include "kabiro.name" . -}}
{{- $ca := lookup "v1" "Secret" .Release.Namespace (printf "%s-ingress-ca" $name) -}}
{{- $leaf := lookup "v1" "Secret" .Release.Namespace (printf "%s-ingress-tls" $name) -}}
{{- $hosts := include "kabiro.ingressHosts" . -}}
{{- if or (ne (empty $ca) (empty $leaf)) (and .Release.IsUpgrade (not $ca)) -}}
{{- fail "The retained managed Ingress TLS identity is missing. Restore its original Secrets; refusing to replace Factory trust." -}}
{{- end -}}
{{- range $previous := list $ca $leaf -}}
{{- if $previous -}}
{{- if or (ne (dig "metadata" "labels" "app.kubernetes.io/instance" "" $previous) $.Release.Name) (ne (dig "metadata" "labels" "app.kubernetes.io/component" "" $previous) "ingress-tls") (ne (dig "metadata" "annotations" "kabiro.org/tls-hosts" "" $previous) $hosts) -}}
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
{{- $generatedCA := genCA (printf "%s.%s Factory Ingress CA" $name .Release.Namespace) 3650 -}}
{{- $generatedLeaf := genSignedCert (first (fromJsonArray $hosts)) nil (fromJsonArray $hosts) 90 $generatedCA -}}
{{- $_ := set $identity "ca" (dict "crt" ($generatedCA.Cert | b64enc) "key" ($generatedCA.Key | b64enc)) -}}
{{- $_ := set $identity "leaf" (dict "crt" ($generatedLeaf.Cert | b64enc) "key" ($generatedLeaf.Key | b64enc)) -}}
{{- end -}}
{{- $_ := set . "_factoryIngressIdentity" $identity -}}
{{- end -}}
{{- toJson (get . "_factoryIngressIdentity") -}}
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
