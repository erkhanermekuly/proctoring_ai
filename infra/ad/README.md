# Сертификаты УЦ Active Directory

Папка подключается к контейнеру `api` только для чтения как `/etc/proctoring/ad`
(`infra/docker/compose.yml`). Сюда кладут **публичный** сертификат корневого УЦ домена
(PEM), которым подписан сертификат LDAPS контроллеров; ключи сюда не кладут.

Сертификат устанавливается локально и не входит в репозиторий.

В `.env`: `AD_CA_CERT_FILE=/etc/proctoring/ad/university-CA.pem`. Отпечаток SHA-256 сверяют
с администратором домена при замене файла:

    openssl x509 -in infra/ad/university-CA.pem -noout -fingerprint -sha256
