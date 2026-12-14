# Model budgets and usage

A model call costs money. A budget sets the most money in USD that model calls can
spend. When a budget is spent, the instance refuses the next model call that the
budget applies to. The usage report shows the tokens, the cost and the calls of one
month.

## The scopes of a budget

Each budget has a scope and a target:

| Scope | What it limits | Target |
| --- | --- | --- |
| `account` | the model calls of one account in one calendar month, from workflows and from chat | an account ID, or `*` |
| `workflow` | the model calls of all runs of one workflow in one calendar month | a workflow name, or `*` |
| `run` | the model calls of each single run of a workflow | a workflow name, or `*` |

The target `*` is the default of the scope. A budget of a specific target overrides
the budget of `*`. For example, an administrator sets a `workflow` budget of 100 USD
for `*` and of 500 USD for `monthly-sales-report`. Then `monthly-sales-report` can
spend 500 USD, and each other workflow can spend 100 USD.

A month is a calendar month in UTC. A new month starts with no spend for `account` and
`workflow`.

## The check before each model call

Before each call to the model vendor, the LLM provider adds the costs of the earlier
calls. It compares each total with the budget that applies:

- For a workflow call, it checks the run, the workflow for this month and the account
  for this month.
- For a chat call, it checks only the account for this month. A chat call has no run
  and no workflow.

If a total is at or over its limit, the call fails with `budget_exceeded`. The error
`details` hold the `scope`, the `target` of the budget, the `limitUsd` and the
`spentUsd`. The step does not retry this error, so the run fails. An administrator can
raise the limit and start a new run. In chat, the person gets a message that points to
the console.

The cost of a call comes from the `price` of the model in the application module. A
model without a price costs 0, so no budget limits it.

A fallback model of the vendor can answer a call that the requested model refused. The
vendor bills each attempt at the price of its model. Give the price of each fallback
model in `fallbackPrices`, a map from the model ID of the vendor to a price. If a
fallback model has no price in the map, the cost uses `price`. The usage record then
marks the cost as an estimate. A model without `price` costs 0, also with
`fallbackPrices`.

The check reads the totals before the call, and the call adds to them after it ends.
Model calls that run at the same time can each pass the check. So together they can go
over the limit by their own cost. The next call then fails.

A run that replays a saved model turn does not call the vendor. So the replay costs
nothing, and the budget does not refuse it.

## Set a budget

An administrator sets a budget on the Models page of the console, or through the API.
[The console](./console.md#set-a-budget) states the page. Each request needs a session
and the permission `zelkova:models`. A caller with an OAuth token gets `403` with
`details.reason = 'session_required'`.

| Request | What it does |
| --- | --- |
| `GET /v1/admin/budgets` | Lists each budget as `{ "items": [...] }`, ordered by scope and target |
| `GET /v1/admin/budgets/<scope>/<target>` | Reads one budget, or answers `404` |
| `PUT /v1/admin/budgets/<scope>/<target>` | Sets the budget. The body is `{"limitUsd": 10}`. The answer is `204`. |
| `DELETE /v1/admin/budgets/<scope>/<target>` | Removes the budget. The answer is `204`, also when no budget exists. |

The limit is from 0 to 9,999,999,999.99, with at most two decimals. A limit of 0
refuses each call of a model with a price. Each other value gets `400`.

For `PUT`, an account that does not exist or a workflow that the application does not
register gets `404`. `GET` and `DELETE` accept each stored target. So you can remove
the budget of a workflow that a later version removed.

Send the target `*` as it is or as `%2A`:

```sh
curl -s -b cookies.txt -X PUT -H 'Origin: <public URL>' \
  -H 'Content-Type: application/json' \
  -d '{"limitUsd":10}' \
  '<public URL>/v1/admin/budgets/account/%2A'
```

Each change writes an `admin` log entry. A new or changed budget writes `budget.set`.
Its `meta` holds `scope`, `target`, `before` and `after`. A new budget has no `before`.
A removal writes `budget.remove`, with `scope`, `target` and `before`.

## Read the usage

`GET /v1/admin/usage` reports the model calls of one month. It needs a session and the
permission `zelkova:models`, and it writes no log entry. It takes two query parameters:

| Parameter | Values | Default |
| --- | --- | --- |
| `month` | `YYYY-MM`, a calendar month in UTC. A month after the current month gets `400`. | the current month |
| `groupBy` | `account`, `workflow` or `model` | `account` |

The answer holds `month`, `groupBy` and `items`, the highest cost first. Each item
holds these fields:

| Field | Value |
| --- | --- |
| `key` | the account ID, the workflow name or the model name. For `groupBy=workflow`, chat calls have the key `null`. |
| `costUsd` | the cost of the calls |
| `inputTokens`, `outputTokens`, `cachedInputTokens` | the tokens of the calls |
| `calls` | each call to the model vendor, also each failed call |
| `failedCalls` | the calls that failed. A failed call has no tokens and no cost. |

The report reads the table `model_calls`. The retention job deletes a row of that table
13 months after the call. So a month that is older than 13 months gives fewer items or
none.

## Related pages

- [Identity and roles](./identity-and-roles.md#models) explains the allowed setting of
  a model and the permission `model:<name>`.
- [Testing](../guides/testing.md#test-a-model-budget) shows how a test sets a budget.
- [Deploy an instance](../guides/deploy.md#the-model-usage-records) explains the usage
  records in PostgreSQL.
