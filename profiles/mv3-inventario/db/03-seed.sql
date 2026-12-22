-- Seed data of the QA database (WP-ADR-030). Fictitious values only: never real people, companies
-- or plates. Company 1 is the one the QA session works in (see compose.qa.yaml).

INSERT INTO inv_vehiculo (cod_empresa, cod_transporte, placas, marca, descripcion, estado, cod_usuario_ing, fec_ingreso)
VALUES (1, 1, 'QAA-0001', 'QA', 'Vehiculo de prueba del Harness', 'A', 1, NOW());
