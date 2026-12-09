# demo-app

Disposable pilot application for the harness. Node 24, no dependencies.

- `npm start` serves on `PORT` (3000 by default).
- `node --test` runs the unit tests.
- `GET /health/live`, `GET /health/ready`, `GET /version` (reports `APP_COMMIT`), `GET /api/slugify?text=`.
- `compose.qa.yaml` is the shared QA environment the harness deploys exact commits to.
