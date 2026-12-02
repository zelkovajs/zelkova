import type { IChangeEvent } from '@rjsf/core';
import type { RJSFSchema, UiSchema } from '@rjsf/utils';
import { useMutation } from '@tanstack/react-query';
import { useRef, useState } from 'react';

import { ApiError } from './api.js';
import type { RunView, RunWait } from './api.js';
import { api, runPath } from './client.js';
import { ErrorMessage } from './components.js';
import { ThemedForm } from './form-theme.js';
import { t } from './messages.js';
import { formValidator } from './validator.js';

/** The JSON Schema keywords whose value holds one more schema for each property. */
const PROPERTY_KEYWORDS = ['properties'] as const;

/**
 * Prepares the answer schema of a wait for the form. The function changes a copy, not the schema.
 *
 * - A boolean without a default gets the default `false`. An empty checkbox then sends
 *   `false`, so the person can say no without a second click.
 * - A schema without a title gets the title "Answer", so a single field has a label.
 */
export function answerFormSchema(schema: object): RJSFSchema {
  const prepare = (node: unknown): unknown => {
    if (typeof node !== 'object' || node === null || Array.isArray(node)) return node;
    const copy: Record<string, unknown> = { ...(node as Record<string, unknown>) };
    if (copy['type'] === 'boolean' && copy['default'] === undefined) copy['default'] = false;
    for (const keyword of PROPERTY_KEYWORDS) {
      const properties = copy[keyword];
      if (typeof properties === 'object' && properties !== null && !Array.isArray(properties)) {
        copy[keyword] = Object.fromEntries(Object.entries(properties).map(([name, value]) => [name, prepare(value)]));
      }
    }
    return copy;
  };
  const prepared = prepare(schema) as RJSFSchema;
  return prepared.title === undefined ? { ...prepared, title: t('answer.title') } : prepared;
}

export interface AnswerFormProps {
  runId: string;
  wait: RunWait;
  /** Receives the run that `POST /v1/runs/<id>/answer` returned. */
  onAnswered(run: RunView): void;
  /** Called after a `409`: a different answer closed the wait, or the run ended. */
  onConflict(): void;
}

/**
 * The form of an open wait, from its answer schema. A submission sends
 * `POST /v1/runs/<id>/answer` with `{ waitId, value }`. The server checks the rule of
 * the wait and the schema again.
 */
export function AnswerForm({ runId, wait, onAnswered, onConflict }: AnswerFormProps) {
  const [schema] = useState(() => answerFormSchema(wait.answerSchema));
  const [formData, setFormData] = useState<unknown>(undefined);
  // The state of the mutation changes one render later. This flag stops a second click in the same moment.
  const submitting = useRef(false);

  const answer = useMutation({
    mutationFn: (value: unknown) =>
      api.request<RunView>(`${runPath(runId)}/answer`, { method: 'POST', body: { waitId: wait.id, value } }),
    onSuccess: (run) => onAnswered(run),
    onError: (error) => {
      if (error instanceof ApiError && error.status === 409) onConflict();
    },
    onSettled: () => {
      submitting.current = false;
    },
  });

  const pending = answer.isPending || answer.isSuccess;
  const uiSchema: UiSchema = {
    'ui:submitButtonOptions': { submitText: pending ? t('answer.sending') : t('answer.send'), props: { disabled: pending } },
  };

  const submit = ({ formData: data }: IChangeEvent): void => {
    if (submitting.current || pending) return;
    submitting.current = true;
    answer.mutate(data as unknown);
  };

  // A 409 shows its own notice on the run page, so the form shows each other error only.
  const conflict = answer.error instanceof ApiError && answer.error.status === 409;
  return (
    <>
      <ThemedForm
        className="max-w-xl"
        schema={schema}
        uiSchema={uiSchema}
        validator={formValidator}
        formData={formData}
        onChange={(event) => setFormData(event.formData)}
        onSubmit={submit}
        showErrorList={false}
        noHtml5Validate
      />
      {answer.isError && !conflict && <ErrorMessage error={answer.error} />}
    </>
  );
}
