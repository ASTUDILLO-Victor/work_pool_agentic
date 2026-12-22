# MySQL of the QA environment of Murano V3 inventario (WP-ADR-030). The init scripts are baked into
# the image instead of bind-mounted: the build checkout is deleted right after the deployment, and
# Docker Desktop keeps a bind-mounted Windows folder locked.
# 8.0 loads dumps from 5.7 and 8.0; the production version is still to be confirmed with the team.
# Pinned by digest, as every image of the harness.
FROM mysql:8.0@sha256:7dcddc01f13bab2f15cde676d44d01f61fc9f99fe7785e86196dfc07d358ae2b
COPY *.sql /docker-entrypoint-initdb.d/
