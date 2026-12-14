# Contrato de la API de demo-app: los mismos 7 casos de la suite node:test del piloto (pilot/demo-qa), escritos para k0lmena.
# Corre contra el ambiente de QA: el Harness fija API_BASEURL con la URL del ambiente.
# El commit que informa /version no se compara acá: el Harness lo compara exacto antes de correr la suite (MACHINE_VERIFIED).
# La columna "consulta" lleva el texto ya codificado para la URL, así los espacios del principio y del final llegan a la API.
@demo-app @api
Feature: Contrato de la API de demo-app

  Scenario: Live y ready responden 200
    When envío un GET a "/health/live"
    Then el status de la respuesta es 200
    When envío un GET a "/health/ready"
    Then el status de la respuesta es 200

  Scenario: /version identifica la aplicación y el ambiente
    When envío un GET a "/version"
    Then el status de la respuesta es 200
    And el campo "application" de la respuesta es "demo-app"
    And el campo "environment" de la respuesta es "qa"
    And el campo "commit" de la respuesta es de tipo "string"

  Scenario Outline: slugify convierte "<texto>" en "<slug>"
    When envío un GET a "/api/slugify?text=<consulta>"
    Then el status de la respuesta es 200
    And el campo "slug" de la respuesta es "<slug>"

    Examples:
      | texto                  | consulta                                  | slug             |
      | Hello World            | Hello%20World                             | hello-world      |
      | Árbol de Navidad       | %20%20%C3%81rbol%20de%20%20%20Navidad!%20 | arbol-de-navidad |
      | --Ya--                 | --Ya--                                    | ya               |
      | Año 2026: ¡Feliz!      | A%C3%B1o%202026%3A%20%C2%A1Feliz!         | ano-2026-feliz   |

  Scenario: Sin el parámetro text, slugify responde 400
    When envío un GET a "/api/slugify"
    Then el status de la respuesta es 400
