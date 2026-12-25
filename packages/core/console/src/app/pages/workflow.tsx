import type { IChangeEvent } from '@rjsf/core';
import type { RJSFSchema, UiSchema } from '@rjsf/utils';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useRef, useState } from 'react';

import type { RunView } from '../api.js';
import { api, workflowsQuery } from '../client.js';
import { ErrorAlert, ErrorMessage, Loading, PageTitle, SectionTitle } from '../components.js';
import { ThemedForm } from '../form-theme.js';
import { IDEMPOTENCY_KEY_HEADER, SubmissionKeys, retryStart } from '../idempotency.js';
import { t } from '../messages.js';
import { WorkflowDiagramView } from '../section-diagram.js';
import { Badge } from '../ui/badge.js';
import { Button } from '../ui/button.js';
import { formValidator } from '../validator.js';

/**
 * `/workflows/<name>`: a form from the input schema of the workflow. A submission
 * starts one run and opens the page of the run. Each submission sends an
 * `Idempotency-Key`. A retry of the same submission sends the same key, so the server
 * starts one run. The server answers `202` for a new run and `200` for the run that
 * already holds the key. The page opens the run for both. Below the form, the page shows
 * the diagram of the workflow, if its code has sections.
 */
export function WorkflowPage({ name }: { name: string }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const workflows = useQuery(workflowsQuery);
  const [formData, setFormData] = useState<unknown>(undefined);
  // The state of the mutation changes one render later. This flag stops a second
  // click in the same moment, so a double click starts one run.
  const submitting = useRef(false);
  const keys = useRef(new SubmissionKeys());

  // A retry of the mutation uses the same variables, so it sends the same key.
  const start = useMutation({
    mutationFn: ({ input, key }: { input: unknown; key: string }) =>
      api.request<RunView>(`/v1/workflows/${encodeURIComponent(name)}/runs`, {
        method: 'POST',
        body: { input },
        headers: { [IDEMPOTENCY_KEY_HEADER]: key },
      }),
    retry: retryStart,
    onSuccess: async (run) => {
      keys.current.succeeded();
      await queryClient.invalidateQueries({ queryKey: ['runs'] });
      await navigate({ to: '/runs/$id', params: { id: run.id } });
    },
    onSettled: () => {
      submitting.current = false;
    },
  });

  if (workflows.isPending) return <Loading />;
  if (workflows.isError) return <ErrorMessage error={workflows.error} />;
  const workflow = workflows.data.find((item) => item.name === name);
  if (workflow === undefined) {
    return (
      <>
        <PageTitle>{name}</PageTitle>
        <ErrorAlert>
          <p>{t('workflow.notFound')}</p>
        </ErrorAlert>
        <Button asChild variant="link" className="px-0">
          <Link to="/workflows">{t('workflow.back')}</Link>
        </Button>
      </>
    );
  }

  const pending = start.isPending || start.isSuccess;
  const uiSchema: UiSchema = {
    'ui:submitButtonOptions': { submitText: pending ? t('workflow.starting') : t('workflow.start'), props: { disabled: pending } },
  };

  const submit = ({ formData: data }: IChangeEvent): void => {
    if (submitting.current || pending) return;
    submitting.current = true;
    const input: unknown = data ?? {};
    // The workflow name is part of the submission. The same input for a different workflow gets a new key.
    start.mutate({ input, key: keys.current.keyFor({ workflow: name, input }) });
  };

  return (
    <>
      <PageTitle>{workflow.name}</PageTitle>
      <p className="mb-2">{workflow.description}</p>
      <Badge variant="outline" className="mb-6">
        {t('workflows.version', { version: workflow.version })}
      </Badge>
      <ThemedForm
        className="max-w-xl"
        schema={workflow.inputSchema as RJSFSchema}
        uiSchema={uiSchema}
        validator={formValidator}
        formData={formData}
        onChange={(event) => setFormData(event.formData)}
        onSubmit={submit}
        showErrorList={false}
        noHtml5Validate
      />
      {start.isError && <ErrorMessage error={start.error} />}
      {workflow.diagram !== undefined && (
        <section aria-labelledby="workflow-diagram">
          <SectionTitle id="workflow-diagram">{t('workflow.diagram')}</SectionTitle>
          <WorkflowDiagramView diagram={workflow.diagram} />
        </section>
      )}
    </>
  );
}
