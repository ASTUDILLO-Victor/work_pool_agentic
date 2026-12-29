# {{title}}

Change of the project {{project}}, approved by {{decidedBy}} on {{date}} (approval {{approval}}).

## What was asked

{{#hasRequest}}
{{request}}
{{/hasRequest}}
{{^hasRequest}}
{{title}}
{{/hasRequest}}

## What was done

{{#hasSummary}}
As the agent that wrote the change put it:

{{summary}}
{{/hasSummary}}
{{^hasSummary}}
TO COMPLETE: the harness has no account of this change from the agent that wrote it.
{{/hasSummary}}

## Where

{{#hasRepository}}
- Repository: {{repository}}
{{/hasRepository}}
- Branch: {{branch}}{{#target}}, meant for {{target}}{{/target}}
- Commits ({{commitCount}}):
{{#commits}}
  - {{sha}} {{subject}}
{{/commits}}
- Files ({{fileCount}}):
{{#files}}
  - {{path}}
{{/files}}
{{#moreFiles}}
  - and {{moreFiles}} more
{{/moreFiles}}

## How it was verified

{{#checks}}
- `{{command}}` passed on {{commit}}, run by the harness.
{{/checks}}
{{#hasReview}}
- Independent review {{review.item}}: {{review.verdict}}.
{{/hasReview}}
{{#hasQa}}
- QA {{qa.item}}: {{qa.verdict}}{{#qa.total}}, {{qa.passed}} of {{qa.total}} tests passed{{/qa.total}}{{#qa.level}}, deployed version verified at level {{qa.level}}{{/qa.level}}.
{{/hasQa}}
{{^hasQa}}
- No QA run of the harness covers this change.
{{/hasQa}}
{{#hasScenarios}}

Acceptance scenarios of the specification "{{spec}}" it implements:

{{#scenarios}}
- {{name}}
{{/scenarios}}
{{/hasScenarios}}
{{#hasLimits}}

## What it does not cover

{{#limits}}
- {{text}}
{{/limits}}
{{/hasLimits}}
