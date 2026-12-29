**QA {{verdict}}** on `{{commit}}` ({{counts}}).

- Environment: {{environment}}, deployed version verified at level {{level}}
- Suite: {{suiteKind}} at {{suiteRef}}
- Evidence manifest: {{manifest}}
- Work Pool item: {{item}}
{{#hasFailures}}

Failed tests:

{{#failures}}
- `{{name}}`
{{/failures}}
{{#more}}
- and {{more}} more
{{/more}}
{{/hasFailures}}
{{#moved}}

This merge request is now at `{{currentHead}}`: the result above is about `{{commit}}`, not about what it holds now.
{{/moved}}
