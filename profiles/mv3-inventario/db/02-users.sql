-- Database users of the QA environment (WP-ADR-030). Murano opens two connections per tenant
-- (src/connections/conexionOrm.ts): <user> for writes (cnxProceso) and <user>_con for reads
-- (cnxConsulta), with the same password. Production grants the second one reads only; so does this
-- environment, so a write through cnxConsulta fails here as it would there.
-- The password is a fixed throwaway value: this database lives on a Docker network without egress
-- and is rebuilt from these files on every deployment.

CREATE USER 'qa_inv'@'%' IDENTIFIED WITH mysql_native_password BY 'harness-qa-db-not-a-secret';
GRANT ALL PRIVILEGES ON qa_inventario.* TO 'qa_inv'@'%';

CREATE USER 'qa_inv_con'@'%' IDENTIFIED WITH mysql_native_password BY 'harness-qa-db-not-a-secret';
GRANT SELECT, SHOW VIEW, EXECUTE ON qa_inventario.* TO 'qa_inv_con'@'%';
