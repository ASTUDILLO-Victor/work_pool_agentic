-- PLACEHOLDER schema of the QA database of Murano V3 inventario (WP-ADR-030).
--
-- This file only proves the plumbing of the QA environment: it holds the two tables the vehicle
-- scenarios use, written by hand from src/entities/invVehiculoModel.ts and segEmpresaParametroModel.ts
-- (the vehicle code comes from the company's 'cod_transporte' parameter). It is NOT the schema of
-- record. It is replaced, unchanged in name, by the team's structure-only dump of one
-- tenant schema:
--   mysqldump --no-data --routines --triggers --events <tenant schema>   (without --databases)
-- The schema is never generated from the TypeORM entities: the entities cover only part of the
-- tables, and several modules use stored procedures.

CREATE TABLE inv_vehiculo (
  cod_empresa     NUMERIC(6, 0) NOT NULL DEFAULT '0',
  cod_transporte  NUMERIC(6, 0) NOT NULL DEFAULT '0',
  placas          VARCHAR(40)   NULL,
  marca           VARCHAR(40)   NULL,
  descripcion     VARCHAR(150)  NULL,
  cod_usuario_ing NUMERIC(6, 0) NULL,
  fec_ingreso     DATETIME      NULL,
  cod_usuario_act NUMERIC(6, 0) NULL,
  fec_actualiza   DATETIME      NULL,
  uso             VARCHAR(10)   NULL,
  estado          CHAR(1)       NULL,
  cod_bodega      NUMERIC(6, 0) NULL,
  PRIMARY KEY (cod_empresa, cod_transporte),
  UNIQUE KEY placas_UNIQUE (placas, cod_empresa),
  KEY XIF1INV_VEHICULO (cod_empresa, cod_transporte)
);

CREATE TABLE seg_empresa_parametro (
  cod_empresa       NUMERIC(6, 0)  NOT NULL,
  cod_parametro     VARCHAR(40)    NOT NULL,
  des_parametro     VARCHAR(255)   NULL,
  tip_parametro     VARCHAR(1)     NULL,
  val_parametro     NUMERIC(16, 0) NULL,
  txt_parametro     TEXT           NULL,
  est_modificable   VARCHAR(1)     NULL,
  cod_modulo        NUMERIC(6, 0)  NULL,
  fec_actualizacion DATETIME       NULL,
  fec_ult_sync      DATETIME       NULL,
  id_proceso_sync   NUMERIC(8, 0)  NULL,
  estado_sync       NUMERIC(2, 0)  NULL,
  PRIMARY KEY (cod_empresa, cod_parametro),
  KEY XIF1SEG_EMPRESA_PARAMETRO (cod_empresa)
);
