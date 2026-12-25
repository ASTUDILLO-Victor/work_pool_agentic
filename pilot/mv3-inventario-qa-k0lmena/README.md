# Suite k0lmena de Murano V3 inventario

Suite de QA que el Harness corre contra el ambiente `qa-mv3-inventario`. Ese ambiente trae su propia
base MySQL y su propio Redis, descartables, en una red sin salida (WP-ADR-030 del Harness).

- **El motor** es el de k0lmenIA, copiado del commit que dice el primer commit de este repositorio.
- **La sesión:** `api/steps/sesion-qa.steps.ts` firma el token de la sesión de QA; nunca hace login contra `seguridad`.
- **Los features:**
  - `contrato.feature`: el contrato y el acceso.
  - `vehiculos.feature`: los escenarios con base, sobre la semilla del Harness (`profiles/mv3-inventario/db/03-seed.sql`).
- **`@requiere-volcado`:** es la etiqueta de los escenarios que necesitan el esquema real del equipo. El perfil del Harness los deja afuera hasta que llegue el volcado. Hoy no hay ninguno.

Para correrla a mano contra el ambiente levantado:

```
cd herramientas/k0lmena
API_BASEURL=http://127.0.0.1:45103 npx cucumber-js --profile api
```
