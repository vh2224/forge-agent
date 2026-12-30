# Standalone task preparation

Canonical contract for the `brainstorm`, `discuss`, `research` and `plan` phases
owned by `forge-task`. The executable owner is
`scripts/forge-task-preparation.js`; the skill supplies phase inputs and invokes
the host tool only when the caller returns a native action.

Na rota sidecar, siga `shared/forge-bidirectional-sidecar.md § Identidade do sidecar exibida na conversa`: o argumento anunciado é o modelo enviado ao adaptador; o modelo aplicado pelo provedor permanece não confirmado.

## Identity has two axes

Routing identity and artifact scope answer different questions and remain
separate in every request:

| Phase | Resolver unit | Agent | Required task artifact |
|---|---|---|---|
| `brainstorm` | `plan-slice` | `forge-planner` | `{TASK_ID}-BRAINSTORM.md` |
| `discuss` | `discuss-milestone` | `forge-discusser` | `{TASK_ID}-CONTEXT.md` |
| `research` | `research-milestone` | `forge-researcher` | `{TASK_ID}-RESEARCH.md` |
| `plan` | `plan-milestone` | `forge-planner` | `{TASK_ID}-PLAN.md` |

The resolver unit preserves existing tier, model and effort preferences. The
request fields `scope: "standalone-task"` and `phase` select the prompt and
artifact contract. A resolver unit never authorizes a milestone path. The
caller never creates or selects a milestone for a standalone task.

## Request and route

The request is versioned data with a validated task ID, canonical working and
context roots, actual host runtime, workflow and dispatch identities, external
result file, constraints, and either bounded prompt text or a validated prompt
file. A continuation adds recorded answers, the prior dispatch identity and its
external result path.

Task IDs delegate to `forge-ids.isValid()` and require
`forge-ids.entityKind(id) === "task"`. This includes sequential IDs, compact
timestamp IDs and accepted dashed timestamp IDs. The destination is derived
only after that validation.

The caller invokes `forge-dispatch-resolve.js` once with the mapped resolver
unit and actual host. It does not pass `worker_mode` by default. An explicitly
authorized mode remains explicit input and keeps the resolver's normal
semantics. The complete route is retained; model, effort, worker and transport
are never reconstructed from prose or inferred from the host.

## Transport

An allowed `native` route produces structured native invocation arguments from
`forge-native-invocation.js`. Codex receives the complete model ID, reasoning
effort and bounded fork history. Claude receives the mapped alias and an
observed agent-frontmatter effort binding. Callers invoke those arguments
unchanged and return the result to the acceptance command. The native host-tool
schemas do not expose a per-call read-only sandbox. Native preparation therefore
uses an output-only contract plus a comparison between the recorded
protected-target baseline and the state at acceptance. It refuses observable
changes. This comparison cannot prove that no restored write or write elsewhere
occurred, so it must never be described as OS-enforced read-only execution.

Every native outcome crosses `--accept-native`. Success carries `route`,
`rawResult`, `invocationTelemetry` and `providerCalled:true`. A tool or adapter
refusal before provider start carries
`{route,nativeFailure:{reason_code,provider_called:false}}`. A failure after a
positively observed provider start carries `provider_called:true` plus the exact
invocation telemetry shape. The reason code is sanitized adapter data, not raw
provider output. True requires positive provider-start evidence from the host;
submitting a tool request alone is insufficient. False means provider start was
not observed and is not proof of absence when the host reports an ambiguous
refusal. These failure acceptances close the durable `started` receipt; they do
not parse or publish an artifact.

An allowed `sidecar` route enters the declared sidecar adapter with the resolved
model and effort under its enforced read-only profile. Both transports return
the same envelope:

```json
{
  "status": "done | partial | blocked",
  "summary": "bounded text",
  "questions": [],
  "artifacts": [{ "path": ".gsd/tasks/<id>/<id>-<SUFFIX>.md", "content": "..." }]
}
```

Workers are instructed never to write canonical preparation artifacts, decision
fragments, STATE, ROADMAP or milestone files. The sidecar enforces its sandbox;
native acceptance refuses protected destinations whose observed state changed
from the recorded baseline. The parent owns validation and publication.

## Validation and publication

`done` requires exactly the one artifact named by the phase and forbids pending
questions. `partial` and `blocked` may carry questions and must carry no
artifacts. Unknown keys, missing or duplicate artifacts, wrong task or phase
paths, backslashes, traversal, control characters, absolute paths, links,
oversized content and untrusted control data are refused before publication.

The parent captures hashes for every allowed destination before provider work.
It persists an exclusive `started` receipt, validates the complete envelope,
persists `ready` before publication, checks all conflicts before the first
write, then publishes atomically. A crash after `ready` replays publication
without another provider call. A changed fingerprint, ambiguous `started`
receipt, failed receipt, symlink or concurrent edit fails closed.

Native acceptance also validates the complete adapter telemetry against the
resolved route. Requested, resolved, argument and observed identities remain
separate. An argument sent to a provider is not evidence that the provider
applied it.

## Questions and continuation

A `partial` or `blocked` discussion returns its questions to the parent without
publishing CONTEXT or marking the phase complete. The host applies
`shared/forge-interaction.md`; a required question remains pending until the
operator answers it explicitly.

Continuation uses a new `dispatchId` and `resultFile`. Its `continuation`
object carries the prior `dispatchId` as `from_dispatch_id`, the prior external
result path as `result_file`, and the recorded explicit `answers`. These fields
participate in the request fingerprint and prompt. The caller verifies that the
prior result is the recorded partial or blocked attempt. Replaying the old
dispatch returns the old pending result; it never treats a later answer as if
it belonged to that attempt. Replaying the completed continuation republishes
only from its `ready` receipt.

## Diagnostic layers

Report the first layer that refused, without collapsing it into provider error:

1. request, task ID, scope or phase validation;
2. preference and route resolution;
3. runtime authorization and declared transport capability;
4. native model, effort, alias, binding or active-tool compatibility;
5. provider process or callback;
6. envelope, artifact and untrusted-output validation;
7. receipt, replay, conflict and publication.

Every outcome retains host, resolved worker, worker mode, requested/resolved
model and effort when those facts exist. `dispatch_allowed:true` proves only the
runtime authorization layer. A refusal before the provider callback records
`provider_called:false` and must not be described as authentication, network or
provider rejection.

Before recommending a host/model change, preference edit or reinstall, inspect
the real caller arguments, current source, installed bytes actually loaded,
route, native compatibility, phase/scope capability, receipt and destination.
Investigation after refusal is read-only. It does not authorize inline
execution, silent fallback, a fabricated milestone or an empty artifact.

## Historical scope

On 2026-09-28, at base `c026685`, the standalone-task preparation caller forced
native transport while publication accepted only milestone paths. This contract
corrects that defect with resolved transport and task-local publication. Treat
the incident as historical evidence: revalidate the current caller and the
installed bytes actually loaded instead of preserving it as a permanent host
limitation.

## Evidence boundary

Offline fixtures may prove routing identity, invocation arguments, validation,
receipts, publication, continuation and replay. They do not prove provider
authentication, real model access, a real installation in an operator profile,
or completion of the originating product ticket.

**Native questions:** Before asking questions, read
`shared/forge-interaction.md` from the source or Forge home and apply its host
adapter. Required unanswered decisions remain pending.

## Plano e recuperação v2

O caller passa execution_contract v2 completo em todas as fases. preflightPlan mede raízes e valida o PLAN inteiro, resolve execute-task e verifica sua capability (incluindo invocação nativa observada), antes de publicar ready. O receipt guarda plan_contract com hashes do plano, raízes e capability; a execução revalida estes fatos e o claim atual. Contrato legado single-root mantém paths relativos; normalização de absolutos é explícita e devolve mapping e hashes.

Um plano novo com raiz implícita passa pela medição do checkout antes da resolução
da rota e da chamada ao provedor. Quando o owner é um pacote dentro de uma cópia
SVN, use a raiz física da cópia no `cwd` e no `execution_contract` e mantenha o
pacote no `contextRoot`. Os caminhos graváveis no plano são relativos à raiz do
contrato. O readback de tentativas existentes mantém a identidade original.

Perguntas são objetos com id estável e question. Continuation carrega answers: [{id, answer}], from_dispatch_id e result_file originais; respostas parciais persistem em .questions.json externo, vinculadas ao receipt original. Strings antigas de pergunta ganham ID determinístico; respostas antigas sem ID devem ser reenviadas com os IDs exibidos, nunca adivinhadas. Pending impede publicação done e novas ações dependentes. Para falhas, use forge-attempt-recovery.js --preparation recovery-request.json conforme shared/forge-bidirectional-sidecar.md; não recomece preparação nem invente novo consentimento.

Transport question entries accept legacy strings or strict `{id, question}` objects (no extra fields). Preparation retains the existing limits: 32 questions, 16 KiB UTF-8 per entry (the full serialized object, including ID), 64 KiB summary and the aggregate payload bound. Receipts keep original `input_pending_questions` separate from accumulated `pending_questions`, so replay preserves the request fingerprint.
# Candidatos salvos e recuperação atestada

`recoverStandaloneTask(request, recovery, deps)` aceita o handle vivo
`deps.transitionAdapter` criado por `forge-recovery-transition.createTransitionAdapter`.
`recovery.transitions: [{type: 'saved-candidate-unreplayable', reference}]` solicita
disposição do candidato exato. O caller deve fornecer a autorização canônica viva,
prova de processo encerrado e callbacks que atestem história e todas as raízes.
Nas transições, `deps.activeCapabilities` informa a ferramenta observada agora;
capacidades do pedido histórico não substituem essa observação. A validação e
a nova tentativa usam essas capacidades sem alterar o pedido/receipt original.
`resolver-context-omission` é exclusivo de milestone: brainstorm/plan standalone
conservam seus scope/phase e nunca fabricam milestone para permitir recuperação.

Presença de candidato, validade do schema e elegibilidade para replay são propriedades
distintas, observadas por `forge-artifact-reconciliation.inspectCandidate` sem escrever.
Candidato com assinatura/manifesto originais válidos segue replay canônico sem inferência,
inclusive em novo processo. Candidato sem broker só admite disposição se o host atestar
por evidência independente a ausência original da proveniência exigida. Apenas não
encontrar um arquivo agora é insuficiente; assinatura/manifesto removidos ou adulterados recusam.
Disposição mantém receipt/candidato originais byte a byte, sem publicação, assinatura
retrospectiva, aprovação de conteúdo ou alteração da tentativa falha.

Os callbacks vivos, contrato do desafio e registro imutável externo estão descritos em
`shared/forge-bidirectional-sidecar.md`, seção Transições restritas de recuperação.
JSON imported/approved/authorized e hashes adjacentes não concedem autoridade.
Após restart, reatestar história/roots e fonte pessoal da autorização permanente.
Mesmo preparação nominalmente readonly reconcilia owner, eventos e todas as raízes
de código possíveis. Escritas legítimas atribuídas do host permanecem intactas;
processo ativo/desconhecido ou escrita desconhecida/estrangeira/concorrente bloqueia.

Conservar identidade física/lógica, claims/generation e gates quando aplicáveis,
perguntas pendentes, histórico, reservas, exclusões e started_at original (deadline_at v1 é histórico inerte).
Handoff nativo externo devolve `reattest-native-handoff` e hash de reserva; antes de
chamar a ferramenta, retomar com `resumeReservation.sha256` e callbacks/autoridade vivos,
validar a invocação real e executar `assertReady` imediatamente no ponto de chamada.
O estado de recovery v2 não tem prazo cumulativo; um v1 é migrado de forma explícita.
Cada sidecar de recuperação recebe o tier safety ceiling (ceilingFromRoute), nunca um restante.
Só destino não tentado, com autoridade viva e capacidades reais, é elegível; a ausência de
prazo não autoriza fallback nem execução inline. O término vem da lista finita de candidatos.
O registro não substitui evidência histórica ausente nem libera automaticamente um caso real.

## Task ligada (S03)

Contrato canônico: `shared/forge-milestone-time.md § Task ligada e endpoint (S03)`. Esta
seção descreve o que o código da preparação já faz para uma task ligada a uma milestone
com contrato; ela não concede autoridade nem substitui a guarda executável.

- **Sem vínculo, nada muda.** A sonda sem vínculo retorna antes de qualquer leitura de
  estado de tempo; prompt, pedido, fingerprint, recibo e resultado de task sem vínculo
  ficam idênticos ao baseline do owner (`forge-linked-task-parity.test.js`).
- **Admissão ligada antes da rota.** `startStandaloneTaskPreparationCore` reaproveita o
  recibo `ready` e valida a continuação; só então, para task ligada, consulta o horizonte
  da task (`decideLinkedTaskEntry`) e, admitida, resolve a rota. A recusa devolve
  `refused` com estágio `linked-task-admission`, `provider_called:false` e nenhum recibo novo.
- **Admissão de novo nas entradas reais.** O closure nativo de uso único, a retomada
  (`recoverStandaloneTask`) e o sidecar de unidade rechecam o horizonte na entrada real,
  mesmo quando a seleção ou a reserva aconteceram abaixo do teto (seleção antes, despacho
  depois). Segundo invoke nativo continua `native-handoff-already-invoked`.
- **Bloco consumido exatamente uma vez.** Para task ligada iniciada, `buildPreparationPrompt`
  traz o bloco de `consumedHandoffBlock` exatamente uma vez em cada uma das quatro fases
  (brainstorm, discuss, research e plan), sem duplicar quando o `## Task Brief` do prompt
  pai já o contém. Task ligada não iniciada, BRIEF adulterado ou handoff alterado recusam
  antes do provider.
- **Precheck do skill.** Antes de cada fase o skill roda
  `forge-linked-task-horizon.js --admit` com a unidade `<unidade da tabela>/<TASK_ID>`
  (`plan-slice`, `discuss-milestone`, `research-milestone` ou `plan-milestone`). Ele só
  antecipa a mensagem; a garantia é a admissão acima.
- **Autoridade.** Nem este contrato nem o texto do skill concedem autoridade. Início,
  continuação, encerramento da cadeia e extensão do horizonte exigem a resposta explícita
  persistida e o handle vivo do host; permissão permanente de routing ou de recovery
  continua sendo só autorização de rota, nunca consentimento funcional.
