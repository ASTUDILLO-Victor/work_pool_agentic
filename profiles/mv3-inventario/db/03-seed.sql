-- Seed data of the QA database (WP-ADR-030). Fictitious values only: never real people, companies
-- or plates. Company 1 is the one the QA session works in (see compose.qa.yaml).
-- The suite's scenarios rely on these rows; each scenario that writes creates its own rows.

-- Vehicles: 1 and 2 are active; the next code the company hands out is 3.
INSERT INTO inv_vehiculo (cod_empresa, cod_transporte, placas, marca, descripcion, estado, cod_usuario_ing, fec_ingreso)
VALUES
  (1, 1, 'QAA-0001', 'QA', 'Vehiculo de prueba del Harness', 'A', 1, NOW()),
  (1, 2, 'QAA-0002', 'QA', 'Segundo vehiculo de prueba', 'A', 1, NOW());

INSERT INTO seg_empresa_parametro (cod_empresa, cod_parametro, des_parametro, tip_parametro, val_parametro, est_modificable)
VALUES (1, 'cod_transporte', 'Secuencia de vehiculos', 'N', 3, 'N');
