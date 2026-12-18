FROM python:3.12-slim@sha256:a6e34c598f2467ed0e9a8d349809fcd8b5c603269512df273a0bb1784edc11b1
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends samba-ad-dc samba-ad-provision samba-common-bin winbind openssl ldap-utils && apt-get clean
COPY --chmod=0755 start.sh /opt/start.sh
ENTRYPOINT ["/opt/start.sh"]
