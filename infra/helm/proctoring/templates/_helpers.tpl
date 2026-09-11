{{/* Общие helpers */}}
{{- define "proctoring.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "proctoring.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s" .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "proctoring.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | quote }}
app.kubernetes.io/name: {{ include "proctoring.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: proctoring
{{- end -}}

{{- define "proctoring.selectorLabels" -}}
app.kubernetes.io/name: {{ include "proctoring.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "proctoring.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "proctoring.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{/*
Образ компонента: registry/repo@digest либо registry/repo:tag. `latest` запрещён (ТЗ §26).
Использование: {{ include "proctoring.image" (dict "root" . "component" "api") }}
*/}}
{{- define "proctoring.image" -}}
{{- $root := .root -}}
{{- $comp := .component -}}
{{- $repo := index $root.Values $comp "image" "repository" -}}
{{- $digest := index $root.Values.global.digest (ternary "api" $comp (eq $comp "apiWs")) -}}
{{- $tag := default $root.Chart.AppVersion $root.Values.global.tag -}}
{{- if eq (lower $tag) "latest" -}}
{{- fail "global.tag=latest запрещён в production (ТЗ §26): используйте версионный тег или digest" -}}
{{- end -}}
{{- if $digest -}}
{{- printf "%s/%s@%s" $root.Values.global.registry $repo $digest -}}
{{- else -}}
{{- printf "%s/%s:%s" $root.Values.global.registry $repo $tag -}}
{{- end -}}
{{- end -}}

{{/* Общие env для api/worker: ConfigMap + Secret */}}
{{- define "proctoring.envFrom" -}}
- configMapRef:
    name: {{ include "proctoring.fullname" . }}-config
- secretRef:
    name: {{ .Values.secrets.existingSecret }}
{{- end -}}

{{- define "proctoring.podSecurityContext" -}}
{{- toYaml .Values.podSecurityContext -}}
{{- end -}}

{{- define "proctoring.containerSecurityContext" -}}
{{- toYaml .Values.containerSecurityContext -}}
{{- end -}}
