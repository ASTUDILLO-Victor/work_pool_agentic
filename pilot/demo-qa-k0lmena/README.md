# demo-qa-k0lmena

API test suite of demo-app on k0lmena, laid out as `k0lmenia init` leaves a QA project: the engine in
`herramientas/k0lmena`, the features in `herramientas/k0lmena/api/features`. The engine files come
from the commit of the k0lmenIA repository named in the first commit message of this repository.

The harness runs the `api` profile of `herramientas/k0lmena/cucumber.js` against the QA environment,
with `API_BASEURL` set to its address, and pins the commit of this repository in each QA item.
There is no `.env`: nothing in this suite needs a secret.
