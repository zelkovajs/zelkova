# Safe with real data

This page prepares the report for real data. The CRM data goes only to a model on
your own computers. Each person gets a monthly model budget. Each administrator signs
in with a passkey or a second factor. The master key of the database stays in Google
Cloud KMS, so a stolen copy of the database shows no data.

The code comes from the example project
[`examples/monthly-sales-report`](https://github.com/zelkovajs/zelkova/tree/staging/examples/monthly-sales-report).
Do [Every night, and from Slack](./every-night-and-from-slack.md) before this page.

## 1. Add a self-hosted model

The example has a second model, `private`. It uses the OpenAI-compatible API of a
runtime on your own computer, for example Ollama. Install the package of the adapter:

```sh
npm install @zelkovajs/model-openai
```

Then register the model beside the hosted model `default`:

<<< ../../../examples/monthly-sales-report/src/app.module.ts#models

- `private` has no `credentials`, because Ollama needs no key.
- `contextTokens` is the context size of the model. Set the same size in Ollama, for
  example with `OLLAMA_CONTEXT_LENGTH=32768`. Ollama cuts a longer prompt and gives no
  error.
- `price` is an internal price that you choose. Without a price, a budget does not
  limit the model.

The configuration file gives the URL and the model ID:

<<< ../../../examples/monthly-sales-report/zelkova.config.ts

Start Ollama, and get the model:

```sh
OLLAMA_CONTEXT_LENGTH=32768 ollama serve
ollama pull llama3.1
```

[Use an OpenAI-compatible model](../guides/openai-compatible.md) states each option.

## 2. Restrict the CRM data to the self-hosted model

The option `restricted` of `@DataContext` names the models that may see the data of
the context:

<<< ../../../examples/monthly-sales-report/src/contexts/crm.context.ts#context

After a run calls an operation of `crm`, the LLM provider refuses each call to a
different model. The refusal has the code `model_not_allowed`. The run also shows the
restriction in the field `restrictedModels`.
[Restricted contexts](../concepts/restricted-contexts.md) states the rules.

## 3. Draft with the self-hosted model

Version 5 of the workflow sends `model` to `llm.generate`. The new input `model` has
the default `private`. The example now has `version: 7`, because [Automate a
website](../guides/browser-adapter.md) adds the supplier report, and version 7 adds the
[sections](../concepts/workflows-and-runs.md#sections). Leave out the supplier report until
you do that guide:

<<< ../../../examples/monthly-sales-report/src/workflows/monthly-sales-report.workflow.ts#workflow

A person can choose `default` in the form of the run. The run then reads the CRM data
and asks the hosted model, so the run fails with `model_not_allowed`. The input shows
that Zelkova keeps the rule, not the code of the workflow.

The sales analyst needs `model:private` to use the new model:

<<< ../../../examples/monthly-sales-report/src/roles.ts

## 4. Set the budgets

An administrator sets the budgets on the Models page of the console. Give each account
a monthly budget with the target `*`. Give one person a different budget with the
account of that person as the target. When the cost of the month reaches the limit,
the LLM provider refuses the next model call with `budget_exceeded`. The budget of
each account is separate, so the runs of the other people go on.
[Model budgets and usage](../concepts/model-budgets.md) states each scope.

## 5. Sign in with a second factor

An owner or an administrator needs a passkey or an authenticator app. The first
sign-in of such a person opens the page `/enroll`. After the enrollment, a password
alone gives no session. A member signs in with a password, as before.
[The console](../concepts/console.md#sign-in) states the steps.

## 6. Keep the master key in Cloud KMS

`zelkova dev` keeps a development key in `.zelkova/`, beside the code. For real data,
keep the master key in a key service. Install the key provider of Google Cloud KMS:

```sh
npm install @zelkovajs/key-gcp-kms
```

Then set these variables before `zelkova migrate` and `zelkova start`:

```sh
export ZELKOVA_MASTER_KEY_PROVIDER=gcp-kms
export ZELKOVA_MASTER_KEY_REF=projects/<project>/locations/<location>/keyRings/<ring>/cryptoKeys/<key>
```

The database then holds each data key only in the form that KMS wrapped. A data key
encrypts the inputs, the results, the questions and the logged data of each run. [The master key](../guides/master-key.md#the-gcp-kms-provider) states the steps,
and [Data security](../concepts/data-security.md#a-stolen-copy-of-the-database)
states what a stolen copy shows.

## The automated test of the scenario

`test/safe-scenario.test.ts` of the example runs this page as a test. It starts the
application module with `startTestInstance`. The model `private` is the real adapter
on a fake runtime, and the master key is in a fake KMS. This part of the test
shows the refusal of the hosted model:

<<< ../../../examples/monthly-sales-report/test/safe-scenario.test.ts#restricted-test

The test also reads each table of the database. It checks that no data key and no
data of a run is there in plain text.
