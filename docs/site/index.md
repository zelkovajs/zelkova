---
layout: home

hero:
  name: Zelkova
  text: A framework for AI agent workflows
  tagline: Run named workflows in TypeScript. Govern each access to data and to models.
  actions:
    - theme: brand
      text: Get started
      link: /getting-started/
    - theme: alt
      text: Overview
      link: /overview/

features:
  - title: Named workflows, durable runs
    details: A workflow is a named job with an input schema. The router returns a run ID at once, and each step saves its result.
  - title: Data only through declared tools
    details: A workflow and a model reach data only through tools. Access management checks each operation against the permissions of the caller.
  - title: A person approves each action of a model
    details: A model can call a read tool at any time. By default, each call of a model to an action tool waits for the approval of a person.
---
