---
name: forge-next
description: "Executa exatamente uma unidade de trabalho e para (step mode)."
allowed-tools: Read, Write, Edit, Bash, Agent, Skill, TaskCreate, TaskUpdate, TaskList, TaskStop, SendMessage, WebSearch, WebFetch
---

## Invocation policy

Pode ser invocada pelo orquestrador quando o operador pedir explicitamente um passo ou uma unidade, no escopo/ID solicitado. Execute exatamente uma unidade e pare após sua verificação e checkpoint; não encadeie chamadas, não abra auto-loop e não substitua por `forge-auto`. Recuperação autorizada continua limitada à mesma unidade. Preserve seleção pessoal, perguntas pendentes, plan/security gates, isolamento, claims, routing, revisão e checkpoints; invocação não concede autorização nem troca modelo/esforço.

Nos despachos sidecar, siga `shared/forge-bidirectional-sidecar.md § Identidade do sidecar exibida na conversa`: anuncie a solicitação pré-disparo e repasse literalmente as linhas `[forge-agente]` do stderr; as linhas `[forge-sidecar]` ficam no registro técnico e só são repassadas nos casos daquele contrato.

Mensagens ao usuário seguem `shared/forge-communication.md` (no repositório ou em `${FORGE_HOME:-~/.forge-agent}/shared`), projetado no bloco gerenciado do CLAUDE.md e do AGENTS.md.

## Personal selection - before any operational load

Apply `shared/forge-direct-actions.md` to eligible direct actions and explicitly
authorized Forge maintenance. Refusal/stop paths below stop that dispatch, not
separately authorized maintenance. Keep original routes/reservations, reconciled
roots, claims, gates and independent review; record the actual executor. A refusal
or standing routing permission alone does not authorize host execution.

For natural-language UAT feedback, apply `shared/forge-direct-actions.md` before
selecting another unit. Eligible known corrections use the existing code directory
and work artifacts, with verification and a personal checkpoint; do not dispatch
a new unit for the correction. Never edit concurrently with a live worker.
An explicit `/forge-next` command retains the lifecycle below.

Before boot or reading personal/run state, load and read the mandatory composition.
A loader failure blocks this phase before snapshot, selection or binding.
The bootstrap block below resolves the script directory, loads `boot` and
`personal-selection`, and only then resolves personal arguments.
Use the emitted `content` as instructions (not only its hash). Before `--select`
or explicit resume/bind, load `--phase personal-selection` with the same command
and read its content; on failure stop without selecting/binding. Before any pause,
restart or durable handoff, load/read `--phase pause`, `--phase restart` or
`--phase handoff` respectively; failure blocks that action. On resumed sessions
reload these compositions before dependent work; keep pending questions durable.

Read `shared/forge-personal-context.md` from the repo or FORGE_HOME before running
the adapter or reading any run/state/handoff. When `forge-context-boundary` returns
personal_checkpoint.status other than ok, report partial continuity and preserve
artifacts; do not silently claim resume persisted. Resolve scripts and call
`forge-cli-helpers.js --resolve-args --args "<explicit ID or empty>" --cwd "<cwd>"`.
An empty argument uses only personal bindings; `none`, `refuse` or `error` stops
before isolation/dispatch. No STATE, global alias, marker, ledger or legacy fallback.
Multiple candidates require a selected ID; attention-required requires reconciliation.
Set RUN_ID/RUN_KIND from the result, WORKING_DIR from the personal snapshot's project.
A selected task routes to `forge-task --resume ID`; do not run a milestone unit for it.
Bootstrap an activate-new milestone before binding or loading its state. For an
explicitly supplied ID, bind with --intent explicit-resume before loading existing
state or handoff artifacts. Inspecting an ID does not bind. Reconcile stale/missing evidence or
pending decisions before dispatch; preserve prior acceptances. Global locks/census
remain concurrency guards, never personal selection inputs.
Personal acceptances must cite immutable question/decision evidence JSON or a stable plan-gate record, never mutable `*-STATE.md` or generated `.gsd/decisions/<M>.md`. Preserve the accepted decision and exact historical hash. Existing stale captures require explicit canonical recapture/reconciliation of that same acceptance; do not ask for the accepted decision again, silently rebind its source, or weaken the stale-source checker.

All references below to STATE mean `.gsd/milestones/{RUN_ID}/{RUN_ID}-STATE.md`.
RUN_ID is mandatory; historical empty-ID/legacy branches below are unreachable.
After run/isolation registration, bind idempotently to capture validated worktree aliases.
Before a durable handoff, run and read:
```bash
node "$FORGE_SCRIPTS_DIR/forge-procedure-context.js" --phase handoff --cwd "$WORKING_DIR" || exit 1
```
Before a pause, run and read:
```bash
node "$FORGE_SCRIPTS_DIR/forge-procedure-context.js" --phase pause --cwd "$WORKING_DIR" || exit 1
```
After every durable handoff (partial/blocked/pause/account/review/compact), and after
advancing the next unit, saveCheckpoint per the shared contract before deactivation.
On complete-milestone, explicitly reconcile pending/nextAction and capture resolved
lastResult from final state/SUMMARY; process inactivity alone is never completion.

```bash
FORGE_SCRIPTS_DIR=$([ -f scripts/forge-cli-helpers.js ] && echo scripts || echo "${FORGE_HOME:-$HOME/.forge-agent}/scripts")
node "$FORGE_SCRIPTS_DIR/forge-procedure-context.js" --phase boot --cwd "$(pwd)" || exit 1
node "$FORGE_SCRIPTS_DIR/forge-procedure-context.js" --phase personal-selection --cwd "$(pwd)" || exit 1
PERSONAL_ARG="$ARGUMENTS"
case "$PERSONAL_ARG" in next|step) PERSONAL_ARG="" ;; esac
RESOLVE=$(node "$FORGE_SCRIPTS_DIR/forge-cli-helpers.js" --resolve-args --args "$PERSONAL_ARG" --cwd "$(pwd)") || exit 1
STATUS=$(node -e "process.stdout.write(JSON.parse(process.argv[1]).status)" "$RESOLVE")
if [ "$STATUS" = "resume" ]; then
  node "$FORGE_SCRIPTS_DIR/forge-procedure-context.js" --phase restart --cwd "$(pwd)" || exit 1
fi
case "$STATUS" in resume|activate-new) ;; *) echo "$RESOLVE"; exit 1 ;; esac
RUN_ID=$(node -e "process.stdout.write(JSON.parse(process.argv[1]).run_id || '')" "$RESOLVE")
RUN_KIND=$(node -e "process.stdout.write(JSON.parse(process.argv[1]).kind || '')" "$RESOLVE")
WORKING_DIR=$(node -e "process.stdout.write(JSON.parse(process.argv[1]).project || '')" "$RESOLVE")
[ -n "$RUN_ID" ] && [ -n "$WORKING_DIR" ] || exit 1
# Route task IDs to forge-task --resume before this milestone-only block.
if [ "$RUN_KIND" = "milestone" ] && [ "$STATUS" = "activate-new" ]; then
  PER_MILESTONE_STATE="$WORKING_DIR/.gsd/milestones/$RUN_ID/$RUN_ID-STATE.md"
  if [ ! -f "$PER_MILESTONE_STATE" ]; then
    mkdir -p "$WORKING_DIR/.gsd/milestones/$RUN_ID" "$WORKING_DIR/.gsd/forge" || exit 1
    # New milestone only: enroll idempotently before durable STATE; retry is safe after either publication (§ Tempo da milestone).
    if ! node "$FORGE_SCRIPTS_DIR/forge-milestone-time-selection.js" --enroll --source forge-next --cwd "$WORKING_DIR" --milestone "$RUN_ID"; then
      echo "Milestone time enrollment failed for $RUN_ID; stop before selection or dispatch." >&2
      exit 1
    fi
    if ! node "$FORGE_SCRIPTS_DIR/forge-state.js" --create "$RUN_ID" --phase estimate-milestone --next-action "Estimate time options for milestone $RUN_ID" --cwd "$WORKING_DIR" > /dev/null; then
      echo "Milestone bootstrap failed for $RUN_ID; stop before binding or dispatch." >&2
      exit 1
    fi
  fi
fi
if [ -n "$PERSONAL_ARG" ]; then
  if ! node "$FORGE_SCRIPTS_DIR/forge-personal-context.js" --bind --project "$WORKING_DIR" --id "$RUN_ID" --intent explicit-resume --json; then
    echo "Personal resume failed for $RUN_ID; preserve artifacts and recover explicitly." >&2
    exit 1
  fi
fi
```

After an explicit bind, display --snapshot and reconcile attention-required before
any adapter or isolation call. This guard grants no new consent for pending decisions.

## Parse arguments

From `$ARGUMENTS`:
- Empty, `next`, or `step` → **STEP MODE** (execute one unit, stop)
- `auto` → tell the user: "Use `/forge-auto` para modo autônomo." and stop.
- A valid work ID selects explicit resume in STEP MODE; invalid arguments stop.

## Tempo da milestone

Contrato canônico: `shared/forge-milestone-time.md` (no repositório ou em
`$FORGE_SHARED_DIR`, instalado em `${FORGE_HOME:-~/.forge-agent}/shared`). Leia-o
antes do dispatch de uma milestone com contrato de tempo; sem contrato, nada desta
seção se aplica e o passo segue igual. Este texto não concede autoridade nem aplica
a guarda: quem decide é o código citado no contrato.

Presença: em toda chamada do adaptador de loop, inclua `time_session` no `--json`
com a sessão do host; o owner grava a presença só quando há contrato. No início da
sessão, antes do dispatch e fora de janela protegida, registre:
```bash
TIME_SESSION="${SESSION_ID:-${CLAUDE_SESSION_ID:-}}"
[ -n "$TIME_SESSION" ] && node "$FORGE_SCRIPTS_DIR/forge-milestone-time.js" --presence session-start \
  --session "$TIME_SESSION" --cwd "$WORKING_DIR" --milestone "$RUN_ID" --json
```
Ao encerrar o passo, o mesmo comando usa `session-end`. Resultado `no-contract` não é erro.

Admissão nativa: antes de toda invocação nativa de unidade de milestone (a unidade
do passo, plan-check, review-fix, extração de memória, pernas nativas de revisão,
fallback e cada re-dispatch do Retry Handler), rode o precheck com a unidade real:
```bash
TIME_UNIT="${unit_type}/${unit_id}"
node "$FORGE_SCRIPTS_DIR/forge-milestone-time-admission.js" --admit-transport \
  --cwd "$WORKING_DIR" --milestone "$RUN_ID" --unit "$TIME_UNIT" --json
TIME_ADMIT_EXIT=$?
[ "$TIME_ADMIT_EXIT" -eq 3 ] && stop
```
Saída 3 para antes de qualquer provider: mostre a mensagem de teto e devolva o
controle ao operador. O precheck só antecipa a recusa; a garantia fica no
transporte. A invocação nativa supervisionada de `scripts/forge-native-invocation.js`
recebe `milestoneTimeContext: { cwd: WORKING_DIR, milestone: RUN_ID, unit: TIME_UNIT }`
(owner físico, nunca `CODE_DIR`) com a ferramenta e as capacidades realmente
expostas pelo host; o sidecar de unidade rechecha a requisição retida; as pernas
externas de revisão recebem o contexto de `shared/forge-review.md`. Recusa de tempo
não tem retry nem fallback. Task avulsa não recebe contexto de milestone.

Recusa na primeira invocação nativa de uma unidade já iniciada: feche pela API do
owner (`refuseNotInvoked` da sessão de entrega nativa, com a testemunha local do
processo e o manifesto imutável) e depois pelo comando `consume-failure` do
adaptador. Nunca fabrique resultado de worker, não edite o snapshot e não force
commit nem release para chegar ao checkpoint.

Esforço observado: a cobertura de workers só é registrada quando o host embute o
loop com `workerObservationReader` criado no processo por `createObservationReader`.
O CLI JSON não fornece esse leitor; o esforço observado fica `desconhecido`,
separado dos intervalos de unidade do controlador, que são só um proxy.

Mensagens de tempo (pt-BR, uma decisão por rodada):
- Aviso: `Prazo da milestone {M} {em risco|excede o saldo}: {consumido} de {teto}, saldo {saldo}, previsão {faixa}. Recomendo {alternativa} porque {motivo}. Opções, sem pré-seleção: estender o teto ({efeito}), reduzir escopo ({efeito}) ou seguir até o teto ({efeito}). Decisão pendente: {ID}. Sem resposta, o contrato atual continua valendo.`
  Aviso dentro do teto e do escopo já autorizados é informativo e não abre pergunta obrigatória.
- Teto: `Teto de tempo da milestone {M} atingido: {consumido} de {teto}. Parou: {o que parou}. Writers em voo: {N}, terminando pela própria vigilância. Decisão pendente: {ID estável}.`
- Drain incompleto: `Drain incompleto em {M}: {writers ou claim ainda em reconciliação}. Nenhum checkpoint foi salvo; a reconciliação segue o fluxo existente. Decisão pendente: {ID ou nenhuma}.`
- Checkpoint: `Checkpoint de tempo salvo em {M}: estouro de {estouro} sobre o teto de {teto}. Decisão pendente: {time-cap-ID}: estender por emenda explícita ou encerrar como parcial. Para retomar depois da extensão: /forge-next.`

Decisões: extensão, redução de escopo e seguir até o teto só valem com resposta
explícita do operador. Abra a pergunta com `forge-pending-questions.js --open`
(`--milestone "$RUN_ID"`, `--unit milestone-time/<id>` e `--set` igual a
`milestone-time-extension`, `milestone-time-scope-reduction` ou
`milestone-time-continue-to-cap`), persista a resposta com `--answer` e só então
chame `forge-milestone-time.js --extend --ceiling-ms <n>` ou
`--decide continue-to-cap|reduce-scope`, com `--question-identity` e `--question-id`,
pelo host que embute `main` com `liveAdapter.getDecisionHandle`. A CLI avulsa
recusa com `time-decision-attestation-required`: a decisão continua pendente e a
chamada não é repetida com outros argumentos. Silêncio, timeout ou JSON importado
nunca aprovam.

Espera humana: ao abrir pergunta obrigatória de milestone com contrato, registre
`forge-milestone-time.js --wait-start <wait_id> --class human --source-kind pending-question --source-ref <identity_sha256>:<question_id>`
com `--cwd "$WORKING_DIR" --milestone "$RUN_ID" --json`; ao resolvê-la, rode
`--wait-end` com os mesmos argumentos. Nenhuma das duas roda dentro de janela
protegida de writer.

Retomada após extensão autorizada: com o mesmo snapshot do loop, chame o adaptador
com `--command resume-budget`. `budget-resume-ready` segue para a unidade que o
controlador selecionar; `linked-reentry-required` só continua por entrada vinculada
explícita (`reenter`); `budget-extension-required`, `budget-checkpoint-required`,
`budget-retained-claim-changed` ou `pending-questions` param e mostram a decisão
pendente. Claim retido exige os adaptadores vivos do host; pelo CLI a prova não se
renova e a retomada recusa.

Opções de prazo (só milestone com adesão; § Opções de prazo antes do roadmap do
contrato): sem roadmap, o adaptador seleciona `estimate-milestone`, unidade de artefato
somente leitura do `forge-planner`. Depois do aceite, o próprio `next` do adaptador
materializa as opções na fronteira segura; enquanto não há escolha, ele devolve
`blocked` com `time-option-pending`. Nesse bloqueio:
1. Abra a rodada (o `next` já materializou o registro quando ela ainda não existe):
   `node "$FORGE_SCRIPTS_DIR/forge-milestone-time-selection.js" --round --cwd "$WORKING_DIR" --milestone "$RUN_ID" --json`.
2. Apresente essa única decisão pelo canal de `forge-question-channel.js --select`
   e `--present` (recomendação primeiro, nada pré-selecionado) e faça a espera
   econômica do contrato de interação; esta execução para sem resposta.
3. Grave só a resposta explícita do operador com
   `--answer --round <ID> --response "<texto exato do operador>" --source user-text|tool-answer`;
   resposta vazia, estrangeira ou conflitante não avança. Nova rodada, mesmo fluxo.
4. O próprio caller do host registra a escolha por `decideObserved`, conforme o
   exemplo executável em `shared/forge-milestone-time.md § Ponte viva dos hosts`.
   Monte o callback com a resposta real já observada no canal nativo ou na conversa;
   o operador não precisa escrever um adaptador. A CLI avulsa `--decide` continua
   recusando JSON/flags como autoridade com `time-decision-attestation-required`.
   Nunca repita essa CLI para destravar o fluxo.
5. Continue com `forge-long-workflow-adapter.js --mode step --command resume-time-option` e o mesmo snapshot;
   `time-option-ready` segue para `plan-milestone`, `time-option-reestimate-ready` para
   a nova estimativa, e qualquer outro código para e mostra a pendência.
Nenhum JSON, flag, `approved:true`, texto de prompt ou silêncio aprova uma opção.

### Conclusão de task sem entrega comprovada

`execution-delivery-required` em complete conserva o begin e a lease: verifique
e publique a entrega canônica do mesmo trabalho, depois complete o mesmo begin.
Não redispare implementação para gerar um recibo. Todo sidecar de execução,
inclusive Codex single-task, usa o unit adapter de `shared/forge-bidirectional-sidecar.md`.

`execution-delivery-recovery-required` em next identifica conclusão antiga já
committed. Preserve snapshot, código, registros e horários. Carregue o procedimento
recovery e siga `shared/forge-delivery.md § Committed task without delivery`:
o host monta os callbacks vivos de autoridade, perguntas e join/reconciliação de
todos os writers/roots, conserva claim e isolamento e usa createRepair para
verificação atual, sem executor nem inferência. Para dono diferente ou inativo,
use a ponte canônica `resumeAndCreateRepair` de
`shared/forge-completion-delivery-recovery.md`, com os três callbacks vivos e o
snapshot exato de owner; ela conserva o claim e a linhagem committed. Não libere
claim para contornar transferência. Ausência de prova do host continua
pendente; PID ausente e JSON approved não autorizam recuperação.

Após a conclusão genuína do sucessor, use `resume-delivery` no mesmo adaptador em
modo step, com snapshot salvo e o `repair_begin_key` de start. Ele valida a
publicação e retorna continue; next continua respeitando uma unidade por rodada.
Não edite lifecycle, workflow ID, contadores ou relógio para desbloquear.

Mensagens das opções de prazo (pt-BR, uma decisão por rodada):
- Decisão: `Decisão de prazo da milestone {M}: {pergunta}. Recomendo {opção} porque {motivo}. Escolha uma, sem pré-seleção: {opção 1} ({consequência}); {opção 2} ({consequência}){; opção 3}. Decisão pendente: {ID}. Sem resposta explícita, o roadmap não é planejado.`
- Evidência insuficiente: `Prazo de {M} sem número para {posição}: evidência local insuficiente ({motivo}). Nenhum prazo foi inventado.`
- Posição inviável: `Posição {posição} de {M} inviável: {motivo}. Ela não recebe prazo nem pode ser escolhida.`
- Nenhuma posição viável: `Nenhuma posição de prazo viável para {M}: {motivo}. Escolha, sem pré-seleção: teto próprio ({efeito}) ou seguir sem contrato ({efeito}). Decisão pendente: {ID}.`
- Roadmap não conforme: `Roadmap de {M} não confere com o prazo escolhido ({código}): {motivo}. O loop parou e nada fora da escolha foi aceito.`
- Escopo não alocado: `Escopo de {M} sem alocação de tempo ({código}): {itens}. Mudança de estrutura depois da escolha exige decisão explícita. Decisão pendente: {ID ou nenhuma}.`
<!-- forge:linked-task:closure:start -->

Task ligada e endpoint (S03; contrato canônico `shared/forge-milestone-time.md § Task ligada e endpoint (S03)`): só milestone com contrato; sem contrato, nada deste trecho se aplica e o loop segue igual. Este texto não concede autoridade: quem decide é o código citado no contrato.

Decisão de prazo com task ligada: quando a opção escolhida traz task ligada autorizada (`create-and-start-after-proven-completion` ou `create-without-auto-start`), o mesmo `--decide` embutido do passo 4 também cria a task e devolve `linked_task {status, task_id, reason}`. `created`, `unchanged` e `resumed` seguem; `linked_task` `creation-pending` (saída 3) se resolve repetindo `--decide` pelo mesmo host que embute `main` com `liveAdapter.getDecisionHandle`. A repetição reatesta a mesma resposta persistida: não é consentimento novo nem pergunta nova. Outro status para e mostra o `reason`. A CLI avulsa `forge-linked-task.js --create` recusa com `linked-task-authorization-required` sem escrita. Com task ligada criada e `milestone_cleanup` igual a `archive` ou `delete`, avise sem alterar a preferência: `Aviso: milestone_cleanup={valor} move ou apaga as fontes de {M} antes do endpoint e impede a prova (endpoint-sources-missing); a task ligada {T} ficaria bloqueada. A preferência não foi alterada.`

Fechamento com endpoint, nesta ordem e só nela:
1. ACK real de `complete-milestone` pelo adaptador de loop (transação, resultado, fronteira e evento canônicos do controlador). SUMMARY, DELIVERY, ledger, checkbox, run inativo, claim liberado, seleção da task ou texto nunca são ACK nem endpoint.
2. `node "$FORGE_SCRIPTS_DIR/forge-milestone-endpoint.js" --verify --cwd "$WORKING_DIR" --milestone "$RUN_ID" --json` (verificação nova do código integrado com os comandos derivados dos `verify:` declarados por raiz).
3. `node "$FORGE_SCRIPTS_DIR/forge-milestone-endpoint.js" --record --cwd "$WORKING_DIR" --milestone "$RUN_ID" --json` (prova positiva; o relógio da milestone congela no endpoint).
4. Com vínculo: `node "$FORGE_SCRIPTS_DIR/forge-linked-task-start.js" --handoff --cwd "$WORKING_DIR" --milestone "$RUN_ID" --json`.
5. Em `create-and-start-after-proven-completion` (lifecycle `handoff-ready`): inicie a task por `/forge-task --resume {T}` ANTES da limpeza de isolamento da milestone; o worktree e a branch da milestone são a base `milestone-branch` do attach.
6. Só depois do início real (lifecycle `started`) ou do encerramento explícito da cadeia roda a limpeza de isolamento da milestone.

Recusa em 2, 3 ou 4 para a cadeia sem descongelar nada nem inventar prova. Com a cadeia bloqueada ou aguardando início explícito (lifecycle `blocked` ou `open`), a limpeza do worktree da milestone é adiada com motivo nomeado (`cadeia bloqueada: {código}` ou `aguardando início explícito da task ligada {T}`) até o início real ou o encerramento explícito da cadeia. `worktree_cleanup_on_complete` e `milestone_cleanup` não mudam e nenhum borrower falso é criado.

Mensagens da cadeia (pt-BR, uma decisão por rodada):
- Endpoint comprovado: `Endpoint de {M} comprovado: conclusão canônica e verificação nova do código integrado ({n} comandos aprovados). Relógio da milestone congelado no endpoint: {consumido} de {teto}.`
- Endpoint não comprovado: `Endpoint de {M} não comprovado ({código}): {motivo}. O relógio não foi congelado e a task ligada {T} continua bloqueada. Decisão pendente: {ID ou nenhuma}.`
- Relógio congelado: `Relógio de {M} congelado em {consumido} de {teto}; o tempo depois do endpoint não consome a milestone.`
- Handoff: `Handoff de {M} para a task ligada {T} produzido. Próximo passo: {início encadeado agora | pedido explícito de início}.`
- Início encadeado: `Início encadeado da task ligada {T} sobre a base {milestone-branch|integrated}. A limpeza de isolamento de {M} roda depois deste início.`
- Cadeia bloqueada: `Cadeia {M} → {T} bloqueada: {motivo}. Limpeza do worktree de {M} adiada ({motivo nomeado}). Recomendo {alternativa} porque {motivo}. Opções, sem pré-seleção: estender a milestone por decisão explícita; encerrar a cadeia (linked-task:close-chain). Decisão pendente: {ID}.`

Decisões da cadeia: início explícito (`linked-task:start`), encerramento da cadeia (`linked-task:close-chain`) e extensão da task (`linked-task:extend:<ms>`) só valem com resposta explícita persistida em `forge-pending-questions` (pergunta aberta por `prepareLinkedDecision` ou `prepareTaskExtension`, resposta gravada por `answerLinkedDecision` ou `answerTaskExtension`) e handle vivo do host (`liveAdapter.getDecisionHandle`, reatestado por `verifyDecision`). `--start`, `--continue`, `--close-chain` e `--extend` só rodam embutidos; a CLI avulsa recusa com `linked-task-authorization-required`, a decisão continua pendente e a chamada não é repetida com outros argumentos. Permissão permanente de routing ou de recovery, JSON importado, flag, SUMMARY, checkpoint, texto deste skill ou silêncio nunca respondem a essas decisões. Este texto distribui o procedimento; a execução pelo cliente instalado continua desconhecida.

<!-- forge:linked-task:closure:end -->

## Bidirectional delivery

After the resolver allowance gate, a Claude sidecar or any artifact unit on
Codex uses `shared/forge-bidirectional-sidecar.md` and
`scripts/forge-unit-sidecar.js`. This branch precedes the historical Codex-only
Branch C/D conditions below. Read that shared contract in full before dispatch;
keep the controller-selected unit and snapshot. Supported artifact units are
research-milestone, research-slice, discuss-milestone, discuss-slice,
estimate-milestone, plan-milestone, complete-slice, complete-milestone and plan-check.
The sidecar request of estimate-milestone carries `description` as plan-milestone does. Execution and
slice planning on Claude use the same entrypoint with their distinct contracts.

Unit icon in progress reports:

| Unit | Icon |
|---|---|
| estimate-milestone | ⏱ |
Native delivery remains native. Unsupported auxiliary units stop specifically.
After successful housekeeping, acknowledge the unit using the loop adapter's
`complete` command before requesting `next`; never discard/reset its snapshot.

## Bootstrap guard

```bash
ls CLAUDE.md 2>/dev/null && echo "ok" || echo "missing"
test -d "$WORKING_DIR/.gsd" || exit 1
[ -n "$WORKING_DIR" ] || exit 1
echo "WORKING_DIR=$WORKING_DIR"

# Resolve runtime scripts dir — prefer local ./scripts (dogfood: edits take effect
# immediately); fall back to ${FORGE_HOME:-$HOME/.forge-agent}/scripts (user-land: installed version).
if [ -f "scripts/forge-parallelism.js" ]; then
  FORGE_SCRIPTS_DIR="scripts"
else
  FORGE_SCRIPTS_DIR="${FORGE_HOME:-$HOME/.forge-agent}/scripts"
fi
echo "FORGE_SCRIPTS_DIR=$FORGE_SCRIPTS_DIR"

# Same resolution for the shared reference specs — the installer COPIES shared/*.md
# into ${FORGE_HOME:-$HOME/.forge-agent}/shared/, so a bare relative `shared/X.md`
# is a dead path in every consumer
# project. See the path convention note right below this block.
if [ -f "shared/forge-review.md" ]; then
  FORGE_SHARED_DIR="shared"
else
  FORGE_SHARED_DIR="${FORGE_HOME:-$HOME/.forge-agent}/shared"
fi
echo "FORGE_SHARED_DIR=$FORGE_SHARED_DIR"

# ── Routing contract (multi-LLM) ────────────────────────────────────────────
# The rules the SESSION itself must obey — resolver decides the engine, sidecar
# gets what routes to it, fallback only via `worker-engine-fallback` — live in
# the project's instruction file, refreshed here so a stale copy never governs a
# run. Idempotent, splices only its own marked block, and prints only changes
# and refusals. Advisory: a failure here is reported, never a reason to stop.
node "$FORGE_SCRIPTS_DIR/forge-instructions.js" --sync --cwd "$WORKING_DIR" --no-create --quiet 2>&1 \
  || echo "⚠ routing contract sync falhou (advisory — o loop segue)"
```

**Path convention — binding for the whole skill.** Every reference below written as
`shared/<name>.md` MUST be read from `$FORGE_SHARED_DIR/<name>.md`. `shared/` in prose is
the canonical *name* of the spec, never a literal path to open. A spec you could not open
is a hard stop for the step that needs it — never a cue to improvise the procedure from
memory. Same rule for `scripts/<name>.js` → `$FORGE_SCRIPTS_DIR/<name>.js`.

**Se CLAUDE.md não existe:** Stop. Tell the user:
> Projeto não inicializado. Execute `/forge-init` primeiro — isso cria o `CLAUDE.md` que restaura o contexto automaticamente ao reabrir o chat.

**Se .gsd/STATE.md não existe:** Stop. Tell the user:
> Nenhum projeto GSD encontrado neste diretório. Execute `/forge-init` para começar.

---

## Load context

Read ONLY these files:
1. `.gsd/milestones/{RUN_ID}/{RUN_ID}-STATE.md`
2. Canonical memory projection (`forge-projection.renderMemory`) for selective injection.
3. `.gsd/CODING-STANDARDS.md` (skip silently if missing)

**Resolve PREFS via the canonical engine CLI (ONE call — never a 3-file md merge in-context).** The S01 engine (`scripts/forge-prefs.js`) reads the jsonc catalog per layer; legacy Markdown without jsonc hard-stops — see `shared/forge-prefs-cutover.md`. It applies the exact same user-global → repo-shared → local-personal precedence (last wins) that the old inline prose described. Do NOT read/merge `~/.claude/forge-agent-prefs.jsonc` + `.gsd/claude-agent-prefs.jsonc` + `.gsd/prefs.local.jsonc` by hand — that is exactly what the CLI does. See `shared/forge-dispatch.md § Per-unit prefs resolution` for the canonical helper.

```bash
PREFS_JSON=$(node "$FORGE_SCRIPTS_DIR/forge-prefs.js" --resolved --explain --cwd "$WORKING_DIR")
PREFS_EXIT=$?
```

**Loud-stop on parse error (M008-CONTEXT decision #2 — the loop ALWAYS stops on a broken config, NEVER degrades to defaults silently):**
```
If PREFS_EXIT != 0:
  - `$PREFS_JSON` carries `errors[]` ({file,line,message}) on stdout; the CLI already printed a
    human message + "corrija o JSONC…" hint on stderr.
  - Surface to the operator: arquivo + linha + como-corrigir (from errors[]).
  - When any `errors[]` entry has `code == "legacy-md-without-jsonc"`, re-emit that entry's
    `errors[].message` VERBATIM, without paraphrasing. Use `shared/forge-prefs-cutover.md § Canonical message`
    as the message contract; STOP without retry or handoff loops (headless-safe).
  - STOP — do NOT dispatch the unit. Do NOT proceed on WORKERS_ENGINE=claude / effort defaults / any fallback value.
```
`warnings[]` (advisory schema validation, `⚠` on stderr) do NOT stop — only exit≠0 halts.

The resolved object is `{ok, prefs, errors[], warnings[], layers}`. Throughout this skill **`PREFS` = `.prefs`** from this one call.

**Extract effort & thinking off the resolved `PREFS` object (defaults identical to the old inline snippet):**
- `EFFORT_MAP` ← `PREFS.effort` (per-phase effort table; default: opus/planning phases = `medium`, sonnet/haiku phases = `low`)
- `THINKING_OPUS` ← `PREFS.thinking.opus_phases` (default: `adaptive`)

Store as: `STATE`, `PREFS` (the resolved `.prefs` object), `ALL_MEMORIES`, `CODING_STANDARDS`.

**Cleanup orphaned tasks** — call `TaskList`. If any tasks have `status: in_progress` (leftover from a previous session), mark them completed before creating new tasks:
```
TaskUpdate({ taskId: <id>, status: "completed" })
```
Skip if TaskList returns empty.

**CODING_STANDARDS section extraction** — to minimize token usage, extract these named sections from the file for selective injection:
- `CS_LINT` — content of `## Lint & Format Commands` section only
- `CS_STRUCTURE` — content of `## Directory Conventions` + `## Asset Map` + `## Pattern Catalog` sections
- `CS_RULES` — content of `## Code Rules` section only
If CODING-STANDARDS.md is missing, all section variables are `"(none)"`.

---

## Isolation setup (branch/worktree)

Apply `forge_isolation` from prefs before dispatching the unit. Idempotent — re-running on every `/forge-next` invocation is safe (`already-on-branch` / `already-exists`). `$ISO_RUN` is the active milestone ID from STATE.md:

```bash
ISO_RUN="$RUN_ID"
ISO_RESULT=$(node "$FORGE_SCRIPTS_DIR/forge-isolation.js" --setup --run "$ISO_RUN" --cwd "$WORKING_DIR")
ISOLATION_MODE=$(node -e "process.stdout.write((JSON.parse(process.argv[1]).mode)||'shared')" "$ISO_RESULT")
WORKTREE_DIR=$(node -e "const r=JSON.parse(process.argv[1]);const w=(r.repos||[]).find(x=>x.worktree&&x.status!=='error');process.stdout.write(w?w.worktree:'')" "$ISO_RESULT")
ISO_ERRORS=$(node -e "const r=JSON.parse(process.argv[1]);process.stdout.write((r.repos||[]).filter(x=>x.status==='error').map(x=>x.path+': '+x.error).join('; '))" "$ISO_RESULT")
ELEVATED=$(node -e "process.stdout.write(String(JSON.parse(process.argv[1]).elevated||false))" "$ISO_RESULT")
ELEV_REASON=$(node -e "process.stdout.write(JSON.parse(process.argv[1]).elevation_reason||'')" "$ISO_RESULT")
echo "ISOLATION_MODE=$ISOLATION_MODE  WORKTREE_DIR=${WORKTREE_DIR:-—}  ISO_ERRORS=${ISO_ERRORS:-none}"
[ "$ELEVATED" = "true" ] && echo "⚠ require_worktree: elevado a worktree ($ELEV_REASON) → CODE_DIR=${WORKTREE_DIR:-?}"
```

Isolation rules (CRITICAL — the operator configured this; honor it):
- `shared` → `WORKER_CWD = $WORKING_DIR`. Nothing else to do.
- `branch` → `WORKER_CWD = $WORKING_DIR`. Workers commit on the `forge/{run}` branch the setup just checked out.
- `worktree` → `WORKER_CWD = $WORKTREE_DIR` (bootstrap value). In a multi-repo workspace, once `$PLAN_PATH` exists the resolver selects the explicit primary repo and emits the complete `repo_roots`/`writable_roots` scope. A fully attributed cross-repo plan is supported; an ambiguous or incomplete plan is refused. `.gsd/**` artifacts ALWAYS stay under `$WORKING_DIR`.
- `ISO_ERRORS` non-empty AND no repo succeeded → STOP and surface the errors. Running un-isolated when the operator configured isolation is NOT an acceptable fallback.
- When mode != shared, emit one line: `⛓ Isolation: {mode} → {branch name or worktree path}`.
- `workers.require_worktree` elevation is static-at-activation (never mid-run); `auto` (default) elevates `shared→worktree` only when `execute-task` resolves to an external write engine (codex/gpt/gemini); `true` always elevates; `false` never elevates. Read-only paths (Branch D plan-slice, review challenger) are exempt. Warn-and-proceed — never blocks; false-positive acceptable, false-negative not. Keep `shared`: `workers.require_worktree: false`.

---

## Orchestrate — STEP MODE

You are the orchestrator. Execute the dispatch loop **exactly once**, then stop.

### 1. Derive next unit

Read `shared/forge-lifecycle.md` section **Milestone selection authority**.
Use the existing controller result in auto mode, or its read-only `--select` CLI
in step mode. Keep the returned milestone/slice/unit identity; do not infer a
second selection from STATE, ROADMAP or PLAN prose.

**Depends-aware task pick (execute-task only):** `forge-next` is strictly **sequential** — never dispatches more than one task — but it must still respect `depends:[]` declared in `T##-PLAN.md` frontmatter. Without this, `forge-next` would try to run tasks in STATE-declared order even when a predecessor is incomplete, producing broken dispatches.

After the dispatch table resolves `unit_type == execute-task`, ask `forge-parallelism.js` which task to pick. The script, invoked with `--max-concurrent 1`, returns the **first pending task in plan order whose `depends:[]` are satisfied** (by `T##-SUMMARY.md` existence). Legacy plans (any task missing `depends`/`writes` frontmatter) fall back to the first pending task in plan order — preserving pre-parallelism behavior exactly.

```bash
SLICE_PLAN=".gsd/milestones/${M###}/slices/${S##}/${S##}-PLAN.md"
BATCH_JSON=$(node "$FORGE_SCRIPTS_DIR/forge-parallelism.js" --slice-plan "$SLICE_PLAN" --max-concurrent 1)
PICK_MODE=$(node -e "process.stdout.write(JSON.parse(process.argv[1]).mode)" "$BATCH_JSON")
PICK_ID=$(node -e "const r=JSON.parse(process.argv[1]);const b=r.batch||[];process.stdout.write(b[0]?b[0].id:'')" "$BATCH_JSON")
```

Handle `PICK_MODE`:
- `single` or `legacy` or `parallel` — use `PICK_ID` as `unit_id` (override STATE's T## if different; the picker knows best). `parallel` mode can still happen here because the script computes the full ready set — just take `batch[0]`. The user only sees one dispatch.
- `none` — all tasks complete; re-derive (should flip to `complete-slice`).
- `blocked` — surface to user: `⚠ Dispatch bloqueado: todas as tasks pendentes dependem de unidades não concluídas. Motivo: {reason}`. Stop without dispatching.
- `error` — stop and surface the error.

If STATE's `next_action` referenced a different T## than `PICK_ID`, emit one line so the user sees the swap:
```
↷ Pulando para {PICK_ID} (STATE apontava para {STATE_T##}, mas {STATE_T##} depende de tasks ainda pendentes)
```

**Crash detection:** Before dispatching `execute-task`, read `T##-PLAN.md`. If it contains `status: RUNNING`, the previous session crashed mid-task. Warn the user:
> ⚠ Task {T##} was interrupted (status: RUNNING). Re-executing from scratch.
Then proceed with dispatch normally (the executor will overwrite the partial work).

**Dynamic routing:** If `T##-PLAN.md` contains `complexity: heavy`, route `execute-task` to `forge-executor` on opus.

**Effort is resolved in step 1.55 below** (after tier resolution), because the per-model capability clamp needs the resolved `$MODEL_ID`. Do NOT resolve effort here.

<!-- forge:dispatch:start -->

**Resolver args (step 1.45).** As of M012 S02 the entire dispatch resolution (engine decision + tier-chain + domain + effort + alias) **collapses into ONE call** to `forge-dispatch-resolve.js` (made in step 1.5 below). This step resolves only the *file* args that call consumes: `$PLAN_PATH` (execute-task frontmatter source) and `$ROADMAP_PATH` (domain tag + risk-escalation source). Everything else — `$ENGINE`, `$DOMAIN_USED`, `$WORKERS_TIMEOUT`, `$CODEX_MODEL`, `$MODEL_ALIAS`, `$TIER`, `$EFFORT` — is emitted by the resolver. Thin caller of `shared/forge-dispatch.md § Worker Engine Routing` (canonical). `forge-next` is sequential — no parallel-batch — so this is simpler than `forge-auto`; the resolver contract (vars, reasons, event) is otherwise identical to the `forge-auto` mirror.
> Cross-reference: `shared/forge-dispatch.md § Worker Engine Routing` (single-call resolver, route_source table, prefs reader, sidecar state machine, fallback) + `scripts/forge-dispatch-resolve.js` (S01). Any change lands there first, then propagates here.

The runtime gate is the delivery boundary. After it allows the unit, `WORKER_MODE == native`
uses the canonical `Agent()` form below; the Codex projection alone rewrites that form to
`spawn_agent()`. `WORKER_MODE == sidecar` loads `shared/forge-sidecar-next.md` on demand for
the supported execute/plan adapters. `DISPATCH_ENGINE` remains adapter and telemetry metadata;
it never selects native versus sidecar delivery.

```bash
# ── Resolver args (all pure resolution folded into forge-dispatch-resolve.js — step 1.5) ──
# Loud-stop reminder (M008-CONTEXT #2 — NOT a bare comment): prefs were already resolved AND
# loud-stop-guarded by the ONE forge-prefs.js --resolved call at Load context. If that resolution
# exited non-zero the run has ALREADY stopped there; there is no silent-fallback dispatch path.
# No engine/domain/worker/tier/effort parsing happens here anymore — the shared resolver reads
# the PLAN frontmatter + ROADMAP itself. Resolve only the *file* args it needs:
PLAN_PATH=""
if [ "$unit_type" = "execute-task" ]; then
  PLAN_PATH=".gsd/milestones/${M###}/slices/${S##}/tasks/${T##}/${T##}-PLAN.md"
fi
ROADMAP_PATH=".gsd/milestones/${M###}/${M###}-ROADMAP.md"
```
`$PLAN_PATH`, `$ROADMAP_PATH` are now set — the *file* inputs the shared resolver reads. `$ENGINE`/`$ENGINE_REASON`/`$DOMAIN_USED`/`$WORKERS_TIMEOUT`/`$CODEX_MODEL` and the runtime verdict are resolved **inside** the single `forge-dispatch-resolve.js` call (step 1.5). The Step 4 dispatch branches on `$WORKER_MODE`.

**Dispatch resolution (step 1.5)** — resolve `{engine, model, alias, tier, domain, route_source, chain, chain_len, reason, effort, effort_reason}` plus the canonical runtime verdict through the **single `forge-dispatch-resolve.js --json` call**. The consume-once tier cursor remains a next-invocation checkpoint: its worker engine is supplied to this same resolver before dispatch, but the cursor is deleted only after an allowed verdict. A refusal therefore preserves the durable advance for the operator's next attempt. No cursor path dispatches or retries in the current invocation.
> Cross-reference: `shared/forge-dispatch.md § Tier Resolution` + `§ Worker Engine Routing → Single-call resolver` + `§ Effort Resolution` (algorithm) and `shared/forge-tiers.md` (canonical tables). The resolver internally calls `forge-routing.js` (cross-engine chain), `forge-model-alias.js` (alias), and applies the tier/effort defaults + precedence + risk-escalation + model-cap clamp.

**Step dispatch refusal boundary (main and review-fix):** the per-run state and any tier cursor
already point at the unit that has not started. Print the stable resolver diagnostics and end this
`/forge-next` invocation. Do not create a timeline task, launch another worker, consume the cursor,
or perform the unit inline. The non-zero shell exit is the stop signal that returns control to the
operator; it does not mutate the already-durable cursor/state.

```bash
dispatch_refusal_stop() {
  printf '✗ %s\n%s\n' "$DISPATCH_REASON_CODE" "$DISPATCH_HINT" >&2
  return 2
}
```

```bash
# ── Dispatch resolution (single call to the shared resolver) ─────────────────────
# forge-dispatch-resolve.js reads prefs from $WORKING_DIR (MEM018 — never $CODE_DIR), parses the
# PLAN frontmatter + ROADMAP, and emits the full ordered contract. NEVER reintroduce a bash
# tier/effort default map or a frontmatter/clamp regex here — that pure logic lives ONLY in the
# resolver now (S01). See shared/forge-dispatch.md § Worker Engine Routing.
FORGE_SCRIPTS_DIR=$([ -f scripts/forge-dispatch-resolve.js ] && echo scripts || echo "${FORGE_HOME:-$HOME/.forge-agent}/scripts")

# Step 4b consume-once cursor is read before resolution so its worker identity passes through the
# same runtime guard. It remains on disk until the verdict is allowed; refusal/error preserves it.
TIER_CURSOR_FILE="$WORKING_DIR/.gsd/forge/tier-cursor-${RUN_ID:-legacy}-${unit_type}-${unit_id}.json"
CURSOR_MODEL=""; CURSOR_ENGINE=""; RESOLVER_WORKER_ARGS=()
if [ -f "$TIER_CURSOR_FILE" ]; then
  CURSOR_MODEL=$(node -pe "(JSON.parse(require('fs').readFileSync('$TIER_CURSOR_FILE','utf8')).model)||''" 2>/dev/null)
  CURSOR_ENGINE=$(node -pe "(JSON.parse(require('fs').readFileSync('$TIER_CURSOR_FILE','utf8')).engine)||''" 2>/dev/null)
  if [ -n "$CURSOR_MODEL" ]; then
    [ -z "$CURSOR_ENGINE" ] && { case "$(node "$FORGE_SCRIPTS_DIR/forge-model-alias.js" --family "$CURSOR_MODEL" 2>/dev/null)" in gpt) CURSOR_ENGINE=codex;; *) CURSOR_ENGINE=claude;; esac; }
    RESOLVER_WORKER_ARGS=(--worker-engine "$CURSOR_ENGINE")
  fi
fi
ROUTE_JSON=$(node "$FORGE_SCRIPTS_DIR/forge-dispatch-resolve.js" \
  --unit-type "$unit_type" --plan "$PLAN_PATH" --unit-id "$unit_id" \
  --milestone "${RUN_ID:-{M###}}" --roadmap "$ROADMAP_PATH" \
  --host-runtime claude "${RESOLVER_WORKER_ARGS[@]}" --cwd "$WORKING_DIR" --json)   # host canônico; renderer projeta codex. SEMPRE $WORKING_DIR, nunca $CODE_DIR (MEM018)
if [ $? -ne 0 ]; then
  # prefs_ok:false → resolver exit 1 (M008-CONTEXT #2 loud-stop; the Load-context prefs gate stays too).
  echo "✗ dispatch resolver halted (prefs error) — see forge-dispatch-resolve.js prefs_errors" >&2
  exit 1
fi
# Single-parse (diagnóstico 2026-08-23): ONE emitter replaces the 19 per-field
# `node -e "JSON.parse(...)"` spawns this block used to run. The emitter sets:
# MODEL_ID, MODEL_ALIAS, TIER, REASON, DOMAIN_USED, ROUTE_SOURCE, CHAIN_LEN,
# ENGINE, DISPATCH_ENGINE, ENGINE_REASON, EFFORT, EFFORT_REASON, WORKERS_TIMEOUT,
# CODEX_MODEL, SIDECAR_MODEL, THINKING_HEADER, DOMAIN, PLAN_TIER, PLAN_WORKER,
# ROUTING_PRESENT, MODEL_APPLIED_JSON, unit_effort, HOST_RUNTIME, WORKER_ENGINE,
# RESOLVED_WORKER_ENGINE, WORKER_MODE, DISPATCH_ALLOWED, DISPATCH_REASON_CODE,
# DISPATCH_HINT, DISPATCH_DECISION, SIDECAR_DECLARED — all eval-safe single-quoted.
eval "$(printf '%s' "$ROUTE_JSON" | node "$FORGE_SCRIPTS_DIR/forge-dispatch-resolve.js" --shell-exports)"
if [ "$DISPATCH_ALLOWED" != "true" ]; then
  dispatch_refusal_stop
  exit 2                         # terminal step boundary; no timeline, worker, cursor consume, or inline fallback
fi
if [ "$DISPATCH_DECISION" = "advisory" ] && [ -n "$DISPATCH_HINT" ]; then
  printf '⚠ %s: %s\n' "$DISPATCH_REASON_CODE" "$DISPATCH_HINT" >&2
  # Advisory is observation only: the resolved runtime/routing fields remain unchanged.
fi

# Step 4b consume: $TIER_CURSOR_FILE is deleted here, adjacent to the spend and only after an
# allowed verdict — a refusal never costs the operator the advance. Consume-once: the file is gone
# before the model it carries is used. Resolver evidence stays in ROUTE_JSON; the cursor overwrites
# the selected model/mode carriers and still executes exactly one unit this invocation.
if [ -n "$CURSOR_MODEL" ]; then
  rm -f "$TIER_CURSOR_FILE"
  MODEL_ID="$CURSOR_MODEL"; MODEL_ALIAS=$(node "$FORGE_SCRIPTS_DIR/forge-model-alias.js" --id "$CURSOR_MODEL" 2>/dev/null)
  REASON="tier-chain-cursor:$CURSOR_MODEL"; ENGINE="$CURSOR_ENGINE"; ENGINE_REASON="tier-chain-cursor:$CURSOR_ENGINE"; DISPATCH_ENGINE="$CURSOR_ENGINE"
  [ "$CURSOR_ENGINE" = "codex" ] && SIDECAR_MODEL="$CURSOR_MODEL"
fi
# $ROUTE_JSON.chain carries forward unmodified — consumed by the Failure Taxonomy via
# `node "$FORGE_SCRIPTS_DIR/forge-routing.js" ... --next-after "$MODEL_ID"` on model_refusal/429/400
# (walks the cross-engine chain → category fallback → ''), BEFORE any cross-tier escalation
# (context_overflow's ladder is separate — re-resolves THROUGH routing at the escalated tier; see
# the Failure Taxonomy below and shared/forge-dispatch.md § context_overflow).

# Step 4-shadow: shadowing warning (risk #3) — routing: configured but not applied (advisory, stderr).
# $ROUTING_PRESENT comes from the contract itself — no second routing read.
if [ "$ROUTE_SOURCE" != "routing" ] && [ "$ROUTING_PRESENT" = "true" ]; then
  echo "⚠ routing: configurado mas não aplicado (route_source=$ROUTE_SOURCE) — frontmatter/legado venceu para $unit_type/$unit_id" >&2
fi

```
`TIER`, `MODEL_ID`, `MODEL_ALIAS`, `ROUTE_JSON` (`chain`), `ROUTE_SOURCE`, `CHAIN_LEN`, `DOMAIN_USED`, `ENGINE`, `ENGINE_REASON`, `EFFORT`, `EFFORT_REASON`, `WORKERS_TIMEOUT`, `CODEX_MODEL`, `SIDECAR_MODEL`, `THINKING_HEADER`, `unit_effort`, `HOST_RUNTIME`, `WORKER_ENGINE`, `RESOLVED_WORKER_ENGINE`, `WORKER_MODE`, `DISPATCH_ALLOWED`, `DISPATCH_REASON_CODE`, `DISPATCH_HINT`, and `REASON` are now set (the allowed tier cursor may have overridden only the attempt carriers). Branch on `$WORKER_MODE` in Step 4. The runtime axes and existing tier/routing/effort axes are additive fields in every dispatch event.

> **Thinking guard (Fable 5 + Opus 5):** the resolver emits `$THINKING_HEADER` (`adaptive` when
> `$MODEL_ID` is `claude-fable-5`, or `claude-opus-5` with resolved effort `xhigh`/`max`; else empty).
> When `$THINKING_HEADER` is `adaptive`, inject `thinking: adaptive` in the worker prompt header (or
> omit the `thinking:` line) regardless of the phase's `thinking:` pref — `claude-fable-5` returns
> HTTP 400 on an explicit `thinking: disabled` at any effort, and `claude-opus-5` returns HTTP 400
> when `disabled` is paired with effort `xhigh`/`max` (Opus 4.7/4.8 accept it at any effort).

`unit_effort` (and `$EFFORT`/`$EFFORT_REASON` for the dispatch event) were set by the resolver above (§ Effort Resolution — unit-type default + frontmatter axis + risk-escalation sync + model-cap clamp). The prompt may carry `effort: {unit_effort}` as diagnostic metadata and, for opus/fable phases, `thinking: {THINKING_OPUS}`. That text never satisfies Claude's effort binding; only an observed per-call Agent effort argument or a fingerprinted matching agent-frontmatter binding does.

**Risk radar gate (plan-slice only):** If `unit_type == plan-slice` and the slice is tagged `risk:high` in ROADMAP, check if `S##-RISK.md` already exists. If not:
```
mkdir -p .gsd/milestones/{M###}/slices/{S##}
Skill({ skill: "forge-risk-radar", args: "{M###} {S##}" })
```
This runs the risk assessment in the current context before the plan-slice agent is dispatched. The produced `S##-RISK.md` will be injected into the worker prompt.

**Security gate (execute-task only):** If `unit_type == execute-task`, scan `T##-PLAN.md` content for security-sensitive keywords using the canonical word-boundary pattern + narrow exception list in `shared/forge-dispatch.md § Security Gate — Keyword Pattern` (formula-once source — do not restate the regex here).

If the base pattern matches (and no exception suppresses it) AND `T##-SECURITY.md` does not already exist in the task directory:
```
Skill({ skill: "forge-security", args: "{M###} {S##} {T##}" })
```
The produced `T##-SECURITY.md` will be injected into the execute-task worker prompt as `## Security Checklist`.

**Cross-run claim gate (execute-task e review-fix):** If `unit_type == execute-task`, run the
**enforcing** cross-run write lease before dispatching. Spec autoritativa: `shared/forge-claim-gate.md`
— the decision table (§ Step 3), the canonical invocation (§ Step 2), B2 e a escalação (§ Step 4) vivem
lá, uma vez só; este bloco só invoca por referência.

`RUN_ID` ausente (step mode sem run registrada, mesmo caso da linha 895) → não há `RunRecord` próprio
para registrar o claim; pular o gate e ecoar o motivo — não há counterpart universe a confrontar sem
uma run própria:
```bash
if [ -z "$RUN_ID" ]; then
  echo "ℹ Claim gate pulado: RUN_ID ausente (step mode sem run registrada) — sem RunRecord próprio para registrar o claim."
else
  # --ready-alternatives: o ready set real da slice, já computado em BATCH_JSON (Step 1) — nunca uma
  # segunda enumeração. Legacy (`BATCH_JSON.mode == legacy`, sem .details.readyCount) → 0 (piso D3).
  READY_ALTERNATIVES=$(node -e "let r;try{r=JSON.parse(process.argv[1])}catch(e){r={}}; const rc=(r.details&&typeof r.details.readyCount==='number')?r.details.readyCount:0; process.stdout.write(String(Math.max(0, rc-1)))" "${BATCH_JSON:-{}}")

  GATE_PLANS=$(node -e "process.stdout.write(JSON.stringify([process.argv[1]]))" "$PLAN_PATH") || exit 1
  GATE_ROOT=$(node "$FORGE_SCRIPTS_DIR/forge-code-dir.js" --resolve --iso-result "$ISO_RESULT" \
    --claim-plans-json "$GATE_PLANS" --run "$RUN_ID" --cwd "$WORKING_DIR") || exit 1
  UNIT_CODE_DIR=$(node -e "const r=JSON.parse(process.argv[1]);if(!['ok','shared'].includes(r.status)||!r.code_dir)process.exit(1);process.stdout.write(r.code_dir)" "$GATE_ROOT") || exit 1
  GATE_JSON=$(node "$FORGE_SCRIPTS_DIR/forge-claim-gate.js" --claim-and-check \
    --run "$RUN_ID" \
    --unit "execute-task/$unit_id" \
    --source plan-writes \
    --plan "$PLAN_PATH" \
    ${UNIT_CODE_DIR:+--code-dir "$UNIT_CODE_DIR"} \
    --ready-alternatives "$READY_ALTERNATIVES" \
    --cwd "$WORKING_DIR" \
    --json)
  GATE_EXIT=$?

  # B2: this unit's physical root was just resolved from its plan and isolation
  # result; no previous unit's CODE_DIR is inherited. A refusal stops the gate.

  # Fail-closed (§ Fail-closed) — exit != 0 ou stdout não-JSON é sempre block/gate-unavailable, loud.
  if [ "$GATE_EXIT" -ne 0 ] || ! printf '%s' "$GATE_JSON" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{JSON.parse(d);process.exit(0)}catch(e){process.exit(1)}})"; then
    echo "⛔ Claim gate indisponível (exit $GATE_EXIT) — tratando como block/gate-unavailable. Nenhum dispatch." >&2
    # MODE == interactive: surface direto, sem run a desativar (§ Step 4 passo 3).
  else
    DECISION=$(node -e "process.stdout.write(JSON.parse(process.argv[1]).decision||'')" "$GATE_JSON")
    CAUSE=$(node -e "process.stdout.write(JSON.parse(process.argv[1]).cause||'')" "$GATE_JSON")
    ESCALATION=$(node -e "process.stdout.write(JSON.parse(process.argv[1]).escalation||'')" "$GATE_JSON")
    NOT_COVERED=$(node -e "process.stdout.write(JSON.stringify(JSON.parse(process.argv[1]).not_covered||[]))" "$GATE_JSON")
    echo "ℹ Claim gate not_covered: $NOT_COVERED"
  fi
fi
```

Mapeamento por decisão (`MODE == interactive` — `shared/forge-claim-gate.md § Step 3`, agido por
referência, nenhuma tabela restatada aqui):

O gateamento aqui é **afirmativo**, e essa é a diferença de polaridade em relação ao `forge-auto`
(onde a task fica em `BATCH` por default): o dispatch só é alcançado pela linha `proceed`. `$DECISION`
só é atribuída no ramo `else` do fence acima — o ramo fail-closed a deixa **não-atribuída de
propósito**, e valor não-atribuído (ou fora do conjunto de quatro) não casa com nenhuma das linhas
abaixo, portanto nunca alcança a instrução de despachar. Não importar a forma do `forge-auto` aqui é
deliberado.

**O que alcança o dispatch é `advised_action`, nunca `decision`.** O eixo advisory/enforcing é
resolvido **pelo módulo** a partir de `parallelism.claim_gate` (spec § Step 0, § Enforcement) — o
consumidor nunca relê a pref. `advised_action == dispatch` → despachar; qualquer outro valor
(inclusive vazio/desconhecido) → **não** despachar. As quatro linhas abaixo governam a **mensagem**,
não o dispatch. Quando `suppressed_action` está presente (postura `advisory`), prefixar o eco com
`⚠ [advisory]` — a cerca computou a recusa e **não** agiu, e isso é dito, nunca silenciado.

- `proceed` → dispatch normal (Step 4 segue).
- `defer` → se `$BATCH_JSON` (ready set real da slice) tem outra task além desta, dispatchar ELA
  nesta invocação (eco nomeando a troca: "↷ Claim gate: {T##} adiada (colisão com run {counterpart}) —
  despachando {OUTRO_T##} no lugar"); senão surface "unidade adiada por claim overlap com run
  {counterpart} — re-rode /forge-next ou resolva a colisão" e parar (step mode já retorna ao operador
  de toda forma).
- `block` → surface IMEDIATO ao operador, **sem** `--wait` longo (o operador está presente — esperar em
  silêncio é pior UX que avisar): nomear counterpart, causa e paths (`.counterparts[].paths`), e as
  saídas legítimas de `shared/forge-claim-gate.md § Step 4`.
- `refuse` → surface da causa nomeada — `undeclared-writes` (plano sem `writes:` — repair no plano),
  `overlap` (medido — nomear paths e counterpart) e `pathless-conceded-item` (item concedido sem path
  — D7) são causas distintas e NUNCA substituídas uma pela outra — sem dispatch, esperar não resolve.
- `escalation` presente (`wait-ceiling`/`defer-cap`) → mesma mensagem do spec § Step 4; step mode não
  tem loop a desativar (só `MODE == auto` desativa a run).

`not_covered` é ecoado ao operador em toda execução do gate (linha acima) — o Overlap advisory abaixo
permanece intacto e distinto deste gate (um é sinal pós-hoc de toque; este é cerca pré-dispatch, cuja
execução é governada por `parallelism.claim_gate`).

**Overlap advisory (before complete-slice):** grave o toque desta run e confronte com as demais runs ativas — o sinal existe para ser visto **antes do merge**.
```bash
node "$FORGE_SCRIPTS_DIR/forge-touch.js" --record "{RUN_ID}" --cwd "{WORKING_DIR}" || true
node "$FORGE_SCRIPTS_DIR/forge-overlap.js" --check --cwd "{WORKING_DIR}" || true
```
Imprima o veredicto ao operador e **siga**. O sinal é advisory: **nunca** bloqueia o `complete-slice`, nunca ordena runs, nunca faz merge. Verdict `inconclusive` significa "não havia o que comparar" e **não** deve ser lido como limpo.

**Review gate (before complete-slice):** If `unit_type == complete-slice`, run the **dialectic review** on the slice diff BEFORE dispatching `forge-completer` (the run branch `forge/{run}` is still unmerged here — it stays unmerged until the operator integrates it — so the diff is intact). This is the challenger × defender confrontation:

1. Idempotency: if `{WORKING_DIR}/.gsd/milestones/{M###}/slices/{S##}/{S##}-REVIEW.md` already exists → skip the gate, proceed to `complete-slice`.
2. Read `review.{mode,style,rounds,ask_in_auto,engine,challenger,challenger_model}` via the cascade in `shared/forge-review.md § Step 0`. If `mode == disabled` → skip.
   - Challenger routing (`review.challenger: claude|codex|gemini`) follows `shared/forge-review.md § Step 0` + the adapter branch in Steps 2/4 (`--engine codex|agy`) — single fallback to `forge-reviewer` when the external CLI is unavailable.
   - `challenger: codex|gemini` forces `engine: agents` (the `workflow` script cannot route an external CLI) — see the precedence block in the spec.
3. Execute the procedure in **`shared/forge-review.md`** with `MODE = interactive`:
   > Antes de despachar cada agente (Challenge e Defense abaixo), exiba o **Spawn Liveness Banner** (ver `shared/forge-dispatch.md § Spawn Liveness Banner`) com duração estimada para `review-challenger` / `review-advocate`.
   - **Engine** (`shared/forge-review.md § Engine workflow`): se `engine: workflow` e a tool `Workflow` estiver no seu tool list (introspecção — NÃO ToolSearch), os três dispatches abaixo (Challenge/Defense/Rebuttal) são substituídos por UMA invocação Workflow; em tool ausente ou erro → fallback agents com warning + evento `review-engine-fallback`. O render do Step 6 e os Steps 7a/7b/8 não mudam.
   - Challenge → `Agent({ subagent_type: 'forge-reviewer', … })`
   - Defense → `Agent({ subagent_type: 'forge-advocate', … })` — pass `DEFENSE_FILE` (crash rail, `shared/forge-review.md § Step 3`); a defense that comes back missing/short/scoreboard-only is **salvaged from that file** before `review-advocate-unavailable` may be emitted.
   - Rebuttal × `rounds` → `forge-reviewer` in rebuttal mode (DEFENSE injected)
   - The native `model:` of `forge-advocate`/`forge-reviewer` comes exclusively from resolved `$ADVOCATE_ALIAS`/`$NATIVE_CHALLENGER_ALIAS`; `$CHALLENGER_MODEL` belongs only to the external challenger. Preserve its original value as history after fallback; literals are a violation detected by `forge-review-audit.js`.
   - Resolve (Step 5 truth table), write `{S##}-REVIEW.md` (Step 6).
   - **CONCEDED items → fix now (Step 7a):** bind `RF_UNIT_ID` to `{S##}` (or `{M###}-triage` at the milestone triage boundary), then consume **`shared/forge-review.md § Step 7a → Runtime resolver gate`** before the claim gate. The shared section owns the runtime posture; do not reproduce its host/worker leg table here. Its executable caller seam in step mode is:
     ```bash
     RF_ROUTE_JSON=$(node "$FORGE_SCRIPTS_DIR/forge-dispatch-resolve.js" \
       --unit-type review-fix --unit-id "$RF_UNIT_ID" --milestone "${RUN_ID:-{M###}}" \
       --host-runtime claude --cwd "$WORKING_DIR" --json)
     [ $? -eq 0 ] || { echo "✗ review-fix resolver halted — fixer not launched" >&2; exit 2; }
     RF_EXPORTS=$(printf '%s' "$RF_ROUTE_JSON" | node "$FORGE_SCRIPTS_DIR/forge-dispatch-resolve.js" --shell-exports)
     [ $? -eq 0 ] || { echo "✗ review-fix resolver exports invalid — fixer not launched" >&2; exit 2; }
     eval "$RF_EXPORTS"
     if [ "$DISPATCH_ALLOWED" != "true" ]; then
       dispatch_refusal_stop
       exit 2                     # return to operator; this is not review-agent-unavailable
     fi
     if [ "$DISPATCH_DECISION" = "advisory" ] && [ -n "$DISPATCH_HINT" ]; then
       printf '⚠ %s: %s\n' "$DISPATCH_REASON_CODE" "$DISPATCH_HINT" >&2
     fi
      RF_ROUTE_JSON_SAVED="$RF_ROUTE_JSON"; RF_HOST_RUNTIME="$HOST_RUNTIME"
     RF_WORKER_MODE="$WORKER_MODE"; RF_DISPATCH_ALLOWED="$DISPATCH_ALLOWED"
     if [ "$RF_WORKER_MODE" = "sidecar" ] && [ "$RESOLVED_WORKER_ENGINE" != "claude" ] && [ "$RESOLVED_WORKER_ENGINE" != "codex" ]; then
       DISPATCH_REASON_CODE="unsupported-sidecar-unit"
       DISPATCH_HINT="review-fix sidecar existe só para as engines claude e codex (engine: ${RESOLVED_WORKER_ENGINE:-vazia}); ajuste host/worker e execute /forge-next novamente."
       dispatch_refusal_stop
       exit 2
     fi
     ```

     Política executável de review-fix (`shared/forge-review.md § Política executável de review-fix`, `review-fix-policy-v1`) na fronteira `slice`; a triagem do Step 9 segue a regra própria descrita no gate de triagem abaixo:
     1. Classifique os concedidos antes do ciclo. Monte o `verdict` de cada R# a partir do Step 5 (ou do retorno do Engine workflow) e decida pela CLI, nunca pela prosa:
        ```bash
        node "$FORGE_SCRIPTS_DIR/forge-review-policy.js" --classify --input "$RF_VERDICTS_FILE"
        ```
     2. Faça antes as perguntas do Step 7b: cada resposta `Refatorar agora` entra no mesmo ciclo com `basis: operator-decision`, nunca num despacho próprio por item.
     3. Concedido que não é fix-now não entra no request. Publique a deferência dele, `**Correção:** não aplicada — deferida para triagem final (<motivo>)`, em vez de despachá-lo:
        ```bash
        node "$FORGE_SCRIPTS_DIR/forge-review-fix.js" --defer "$RF_DEFER_REQUEST"
        ```
     4. Um ciclo é um único request agrupado (concedidos fix-now com `basis: dual-verdict` mais as respostas `Refatorar agora`) com um único `dispatchId`, gerado uma vez e reutilizado no replay; o request de `--prepare-native` leva esse `dispatchId`. O claim gate abaixo usa só os itens desse request. No máximo 2 ciclos por slice, dentro do orçamento medido de 50%.
     5. A admissão roda dentro do despacho (adaptador sidecar ou `--prepare-native`), nunca no lugar dele. Uma recusa nomeada (`review-fix-cycle-limit`, `review-fix-budget-exhausted`, `review-fix-not-fix-now`, `review-fix-policy-invalid`) não lança nada: sem retry, sem bypass, sem correção inline e sem outro worker. Os itens ficam `não aplicada — deferida para triagem final (<código>)` e vão para o Step 9. Em `review-fix-not-fix-now`, reconstrua o request só com os itens admissíveis e repita o claim gate.
     6. Depois de cada decisão, admitida ou recusada, repasse verbatim a linha `⚖` desta leitura somente leitura (`RF_MILESTONE_ID` = `${RUN_ID:-{M###}}`):
        ```bash
        node "$FORGE_SCRIPTS_DIR/forge-review-policy.js" --status --cwd "$WORKING_DIR" --milestone "$RF_MILESTONE_ID" --slice "$RF_UNIT_ID"
        ```
     7. Depois do fix roda só a verificação dirigida dos itens corrigidos (`verify_paths`, comandos ligados aos itens e regressão dirigida), sem nova revisão. Falha deixa o item `falhou — deferida para triagem final`; achado ou regressão nova vai para a triagem final com a evidência.

     Only after this allowed verdict, run the cross-run claim gate per that same shared section + `shared/forge-claim-gate.md` (`--unit "review-fix/{S##}"`, `--conceded` from the CONCEDED `path:line` items, and its decision table, never restated here). With `RF_WORKER_MODE == sidecar` (engine claude|codex) and decision `proceed`, run `shared/forge-review.md § Sidecar review-fix branch` (boundary `slice`, or `milestone-triage` for Step 9) from `RF_ROUTE_JSON_SAVED`; the adapter publishes the per-R# lines and a failure defers the items to Step 9. With `RF_WORKER_MODE == native`, first run `forge-review-fix.js --prepare-native` exactly as
`shared/forge-review.md § Mandatory native preparation (before build/invoke)` prescribes,
with explicit VCS and items including `verify_paths`. Stop the fixer before build/invoke
on failure; retain the exact output as `nativePreparation` with `rawResult` for
`--accept-native` (no reconstructed snapshot). Re-derive/re-gate legacy claims; SVN
allows only `auto_commit:false`. Native SVN preparation uses the bounded claim-container plus protected-metadata profile from that section. Retain its immutable scope through acceptance; never substitute a whole-checkout snapshot, recursive root SVN command or global svnversion. Reproduce capture failures only in tiny temporary SVN labs; preserve caches and running watchers. Then build review-fix through `buildNativeInvocation` from the saved route and active capabilities; invoke its returned tool/arguments unchanged and validate the result with `forge-review-fix.js --accept-native`. A resolver refusal ends this step invocation before worker creation; an actual review-worker throw remains advisory under the unavailability rule below.
   - **OPEN items (Step 7b, interactive):** each OPEN objection is put to the user via `AskUserQuestion` — `Manter abordagem` / `Refatorar agora` (dispatches a `review-fix` unit for the accepted items) / `Criar follow-up` (creates an item per `shared/forge-review.md § Item capture`, source `review/{S##}/{R#}`, plus the pointer line in `.gsd/KNOWLEDGE.md § Review follow-ups`) — and the decision is written back into `{S##}-REVIEW.md`.
   - Append the `review` event to `events.jsonl` (Step 8).
4. The gate **never blocks on review-worker unavailability** — any `Agent()` throw is recorded and the step proceeds to `complete-slice` regardless. A runtime resolver refusal is an enforcing pre-dispatch boundary and returns control to the operator instead.
   - On throw, follow `shared/forge-review.md § Agent unavailability (review-agent-unavailable)`: retry first via `shared/forge-dispatch.md § Retry Handler`; if the agent stays unavailable, emit `review-agent-unavailable` (`review-advocate-unavailable` | `review-challenger-unavailable`) — **never** the CRITICAL failure path.

   > **REGRA CRÍTICA:** o orquestrador NUNCA produz veredito de review no lugar de um agente indisponível — nem defesa, nem réplica, nem julgamento de objeção alheia. A única ação permitida é registrar a indisponibilidade e escalar ao humano (interativo) ou deferir à triagem final (auto).

   - **Política deste modo (`MODE = interactive`):** advogado indisponível — **só depois** de a salvage do `DEFENSE_FILE` não render nenhum veredito (`shared/forge-review.md § Step 3`) — ⇒ objeções sobem **cruas** ao humano via `AskUserQuestion` (Step 7b), sem veredito fabricado, com Rebuttal PULADO e a ressalva de adversarialidade reduzida no artefato. Challenger indisponível ⇒ `{S##}-REVIEW.md` mínimo registrando a indisponibilidade (proibido renderizar como limpo — ausência de review não é aprovação).

> Fires ONLY when the derived unit is `complete-slice`. Boundary is per-slice; standalone `/forge-task` keeps its own step-5.5 review. After the gate, dispatch `forge-completer` normally.
>
> Em milestone, a revisão dialética roda só aqui, uma vez por slice (`shared/forge-review.md § Política executável de review-fix → Fronteira de revisão`); revisão por task dentro da milestone exige `review.milestone_task_review: true`. Uma perna recusada com `review-per-task-in-milestone` ou `review-already-completed` (exit 2, `provider_called:false`) para antes do provider: não é indisponibilidade de revisor, não tem retry nem fallback para outro revisor ou família e não produz `{S##}-REVIEW.md` limpo nem mínimo.

**Slice git guard (around complete-slice):** `complete-slice` never integrates a branch — no unit of the loop does; integration is the operator's act on the delivered `forge/{run}` branch (`agents/forge-completer.md § Git boundary — complete-slice`). Snapshot the checkout **before** dispatching, verify **after** the worker returns:

```bash
# before Agent("forge-completer", ...)
node "$FORGE_SCRIPTS_DIR/forge-slice-git-guard.js" --snapshot --cwd "$CODE_DIR" --gsd-dir "$WORKING_DIR/.gsd" --run "$RUN_ID" --unit "complete-slice/{S##}" > /dev/null
# after it returns
node "$FORGE_SCRIPTS_DIR/forge-slice-git-guard.js" --verify --cwd "$CODE_DIR" --gsd-dir "$WORKING_DIR/.gsd" --run "$RUN_ID" --unit "complete-slice/{S##}"
```

The snapshot is written to `.gsd/forge/` on purpose — shell variables do not survive between Bash calls. `--gsd-dir` and `--run` are **not optional here** (item #112): `--cwd` is the `CODE_DIR`, so without `--gsd-dir` the baseline lands inside the worktree — against the `.gsd/**`-stays-in-the-workspace convention, and as an untracked file that can make `cleanupWorktreeOne` report `skipped (dirty)`; and without `--run` two runs closing the same `{S##}` in one workspace share a file, so one run's baseline answers for the other. The baseline is **spent by the verify** — call `--snapshot` immediately before every dispatch, never once for several verifies, or the second one reports `inconclusive` (never `clean`). Exit `3` = violation (moved checkout, advanced default branch, or new merge commit): print it LOUDLY to the operator with the offending detail, append a `slice-git-violation` event, and **do not push** — nothing is pushed yet, so `git reset --hard` on the default branch still recovers it. Verdict `inconclusive` means nothing was measurable (no git repo, unresolved default branch) and **must not** be read as clean. The guard never blocks the loop; it reports.

**Review triage gate (before complete-milestone):** If `unit_type == complete-milestone`, run the milestone-final triage (`shared/forge-review.md § Step 9`) BEFORE dispatching `forge-completer`. In pure forge-next sessions OPEN items were already decided live per-slice, so this usually finds nothing and skips silently — it exists for mixed sessions (slices run under `forge-auto` with `ask_in_auto: defer`, milestone closed via `forge-next`): scan all `{S##}-REVIEW.md` for pending `deferido`/`falhou — deferida` items, triage each via `AskUserQuestion`, dispatch ONE `review-fix/{M###}-triage` for the `Refatorar agora` items (`Criar follow-up` items create an item per `shared/forge-review.md § Item capture`, source `review/{S##}/{R#}`, plus the pointer line in `.gsd/KNOWLEDGE.md § Review follow-ups`), write decisions back, append the `review-triage` event. Never blocks the close-out.

Na coleta, conte também `Correção: não aplicada — deferida para triagem final (<motivo>)` (concedido sem fix-now ou recusado por teto, orçamento ou política — `shared/forge-review.md § Política executável de review-fix`). O despacho `review-fix/{M###}-triage` é a decisão explícita do operador: fica fora do filtro corrigir-agora e do teto por slice, é admitido com `counted:false` e registrado, continua num único despacho agrupado e, depois dele, roda só a verificação dirigida.

**Plan-check gate (between plan-slice and first execute-task):**

After a successful `plan-slice` unit, before dispatching the first `execute-task` for the same slice, run the plan-check gate:

1. **Read `plan_check.mode` via the canonical engine CLI** (single-knob convenience form — reads the jsonc catalog per layer; legacy Markdown without jsonc hard-stops — see `shared/forge-prefs-cutover.md`; NEVER a 3-file cascade node -e merge, MEM001 M005):
   ```bash
   PLAN_CHECK_MODE=$(node "$FORGE_SCRIPTS_DIR/forge-prefs.js" --resolved --key plan_check.mode --cwd "$WORKING_DIR" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{let m=String(JSON.parse(d).value||'').toLowerCase();process.stdout.write((m==='advisory'||m==='blocking'||m==='disabled')?m:'disabled')}catch(e){process.stdout.write('disabled')}})")
   ```
   Store as `PLAN_CHECK_MODE` (default `disabled` on absence/parse error — flipped 2026-08-23: 21/21 measured advisory runs never changed the flow; `advisory`/`blocking` are opt-in).

2. **If `PLAN_CHECK_MODE == "disabled"`:** skip — do not invoke the plan-checker. Proceed to first `execute-task`.

3. **Idempotency check:** if `{WORKING_DIR}/.gsd/milestones/{M###}/slices/{S##}/{S##}-PLAN-CHECK.md` already exists, skip — do not re-invoke the plan-checker.

4. **Aggregate MUST_HAVES_CHECK_RESULTS:**
   Use `$WORKING_DIR` (captured in bootstrap via `pwd` — always forward-slash, Windows-safe). For each `T##-PLAN.md`:
   ```bash
   for plan in "$WORKING_DIR/.gsd/milestones/{M###}/slices/{S##}/tasks"/T*/T*-PLAN.md; do
     node "$FORGE_SCRIPTS_DIR/forge-must-haves.js" --check "$plan"
   done
   ```
   Capture stdout JSON. Build an array of `{task_id, legacy, valid, errors}`. Serialize to JSON as `MUST_HAVES_CHECK_RESULTS`.

5. **Fill the plan-check template** from `shared/forge-dispatch.md § plan-check` with `$WORKING_DIR` (not raw CWD — always use the bash-captured variable), `{M###}`, `{S##}`, `{PLAN_CHECK_MODE}`, `{MUST_HAVES_CHECK_RESULTS}`.

   No host Codex, o despacho nativo do `forge-plan-checker` (este passo e a
   re-execução e. do loop de revisão) roda dentro de `forge-native-readonly-guard.js`
   em modo `full`. Antes do spawn, capture com um `--code-root` por raiz de código
   guardada, a publicação exata do PLAN-CHECK da slice, o append de eventos e, só
   quando o pai detém esse lease e esse run, `--own-lease` e `--own-run`
   (`OWN_LEASE_UNIT` e `OWN_RUN_ID` vazios quando não detém). `PLAN_CHECK_BASELINE`
   é um arquivo novo fora das raízes guardadas e de `.gsd`; falha na captura
   impede o spawn.
   ```bash
   node "$FORGE_SCRIPTS_DIR/forge-native-readonly-guard.js" --capture --owner "$WORKING_DIR" \
     --code-root "${CODE_DIR:-$WORKING_DIR}" --mode full \
     --allow-publication ".gsd/milestones/{M###}/slices/{S##}/{S##}-PLAN-CHECK.md" \
     --allow-append .gsd/forge/events.jsonl \
     ${OWN_LEASE_UNIT:+--own-lease "$OWN_LEASE_UNIT"} ${OWN_RUN_ID:+--own-run "$OWN_RUN_ID"} \
     --out "$PLAN_CHECK_BASELINE" || stop
   ```
   Depois do retorno terminal e antes do passo 7, rode
   `forge-native-readonly-guard.js --verify "$PLAN_CHECK_BASELINE" --writer-stopped`.
   Saída 3 ou 4 para antes do próximo writer: o resultado do plan-checker não é
   usado, a falha nomeada e os caminhos relativos são mostrados ao operador e nada
   é revertido até a reconciliação do owner.

6. **Dispatch:**
   > Antes de despachar o plan-checker, exiba o **Spawn Liveness Banner** (ver `shared/forge-dispatch.md § Spawn Liveness Banner`) — duração estimada `plan-check`: ~1–2 min.
   ```
   Agent({ subagent_type: 'forge-plan-checker', prompt: <filled-template> })
   ```

7. **Parse the worker result** — extract `plan_check_counts: {pass, warn, fail}` from the `---GSD-WORKER-RESULT---` block.

8. **Append to `{WORKING_DIR}/.gsd/forge/events.jsonl`** (I/O errors MUST propagate — no silent-fail):
   ```json
   {"ts":"<ISO-8601>","event":"plan_check","milestone":"{M###}","slice":"{S##}","mode":"{PLAN_CHECK_MODE}","counts":{"pass":N,"warn":N,"fail":N}}
   ```

9. **Branch on `PLAN_CHECK_MODE`:**
   - `advisory` → proceed to the plan gate (interactive) → symbol-check gate → first `execute-task` regardless of counts.
   - `blocking` → enter the **Blocking-mode revision loop** below.
   - (`disabled` already handled in step 2.)

10. **Forward-compatibility note:** future M004+ may add per-dimension enforcement. The current wire passes through all dimension counts to events.jsonl so future code can filter.

> This gate fires ONLY when transitioning from a just-completed `plan-slice` to the first `execute-task` of the same slice. When deriving the next unit (Step 1) results in `execute-task` AND the previous completed unit was `plan-slice` for the same slice, run this gate. For subsequent `execute-task` dispatches within the same slice, the idempotency check (step 3 above) ensures the gate is a no-op.

**Plan gate (interactive) (after plan-check gate, before symbol-check gate):**

Roda o handshake interativo do plan gate (spec autoritativa: `shared/forge-plan-gate.md`) no boundary do `forge-next`: após o `forge-plan-checker` retornar `plan_check_counts` e escrever `{S##}-PLAN-CHECK.md` (plan-check gate acima) e **antes** do symbol-check gate / primeiro `execute-task`. `forge-next` é sempre interativo → `MODE = interactive`. `forge-auto` NÃO executa este gate (`MODE = auto` → degradação auditável; ver `shared/forge-plan-gate.md § Degradation by mode`).

**Binding forge-next (conforme `shared/forge-plan-gate.md` tabela de consumidores):**

| Campo | Valor |
|-------|-------|
| UNIT | `plan-slice/{S##}` |
| PLAN_GLOB | `{S##}-PLAN.md` + `tasks/*/T##-PLAN.md` |
| MODE | `interactive` (forge-next é sempre interativo) |
| Approval marker | `{S##}-PLAN-GATE.md` |
| GATE_MARKER path | `{WORKING_DIR}/.gsd/milestones/{M###}/slices/{S##}/{S##}-PLAN-GATE.md` |

> **R4 (batching de findings — resolvido para planos estruturados):** planos do `forge-next` têm `plan_check_counts` reais e podem ter múltiplos `warn`/`fail` por dimensão e task. Regra operacional: findings `fail` são SEMPRE perguntas individuais; findings `warn` podem ser agrupados em UMA `AskUserQuestion` (até 4 por call) somente quando compartilham a mesma dimensão OU a mesma task-id — caso contrário, perguntas separadas. Cada finding agrupado mantém sua própria resolução registrada individualmente no marker.

> **Não-aninhamento de plan mode:** o `forge-next` roda no contexto do orquestrador, que não carrega plan mode herdado. O gate usa **somente `AskUserQuestion`** — NÃO usa `EnterPlanMode`/`ExitPlanMode`. Ver `shared/forge-plan-gate.md § Plan-mode non-nesting`.

> **NUNCA** usar `{S##}-PLAN-CHECK.md` como marker de aprovação — esse arquivo pertence ao `forge-plan-checker` (agente advisory separado).

**Skip conditions (verificar antes de qualquer bloco bash):**

1. `{S##}-PLAN-GATE.md` já existe com `status: approved` → pular (resume idempotente pós-compactação, não re-pergunta o operador). Prosseguir diretamente ao symbol-check gate.
2. `plan_gate.interactive == off` → pular o gate inteiro; comportamento batch-advisory atual intocado (sem preview, sem `AskUserQuestion`, sem marker).

---

#### Gate Step 0 — Read da pref `plan_gate:` (canonical engine CLI)

Both knobs read via the canonical engine CLI (single-knob convenience form — reads the jsonc catalog per layer; legacy Markdown without jsonc hard-stops — see `shared/forge-prefs-cutover.md`; NEVER a 3-file cascade node -e merge, MEM001 M005). Defaults byte-identical to the old inline cascade: `interactive=always` (whitelist `always|auto|off`), `ask_in_auto=defer` (whitelist `defer|off`).

```bash
INTERACTIVE=$(node "$FORGE_SCRIPTS_DIR/forge-prefs.js" --resolved --key plan_gate.interactive --cwd "$WORKING_DIR" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{let v=String(JSON.parse(d).value||'').toLowerCase();process.stdout.write(['always','auto','off'].includes(v)?v:'always')}catch(e){process.stdout.write('always')}})")
ASK_AUTO=$(node "$FORGE_SCRIPTS_DIR/forge-prefs.js" --resolved --key plan_gate.ask_in_auto --cwd "$WORKING_DIR" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{let v=String(JSON.parse(d).value||'').toLowerCase();process.stdout.write(['defer','off'].includes(v)?v:'defer')}catch(e){process.stdout.write('defer')}})")
```

**Semântica da pref `interactive`:**

| Valor | Comportamento |
|-------|---------------|
| `always` (default) | Conduzir o gate em todo plano — preview + aprovação sempre, mesmo all-pass. |
| `auto` | Conduzir só quando `warn > 0` ou `fail > 0`. Auto-aprovar silenciosamente se `warn==0 && fail==0`. |
| `off` | Pular o gate inteiro — comportamento batch-advisory atual. Ir direto ao symbol-check gate. |

---

#### Gate Step 0a — Idempotency / GATE_MARKER

```bash
GATE_MARKER="$WORKING_DIR/.gsd/milestones/{M###}/slices/{S##}/{S##}-PLAN-GATE.md"
```

```bash
if [ -f "$GATE_MARKER" ] && grep -qF "status: approved" "$GATE_MARKER" 2>/dev/null; then
  echo "Plan gate already approved — skipping (resume after compaction)"
  # Prosseguir diretamente ao symbol-check gate
fi
```

**Regras de skip (após ler a pref e verificar idempotência):**

```bash
# skip: interactive off
if [ "$INTERACTIVE" = "off" ]; then
  # Pular gate — comportamento batch-advisory atual
  # Prosseguir ao symbol-check gate
fi

# auto-approve: interactive=auto + all-pass
if [ "$INTERACTIVE" = "auto" ] && [ "${plan_check_counts_warn:-0}" -eq 0 ] && [ "${plan_check_counts_fail:-0}" -eq 0 ]; then
  mkdir -p "$(dirname "$GATE_MARKER")"
  cat > "$GATE_MARKER" << 'EOF'
---
status: approved
approved_at: {ISO8601}
consumer: forge-next
unit: plan-slice/{S##}
---
Plan auto-approved (all-pass, interactive: auto). Execution may proceed.
EOF
  GATE_EDITS=0
  # Append plan-gate event (outcome: skipped — auto-approve silencioso)
  printf '%s\n' "{\"ts\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"event\":\"plan-gate\",\"milestone\":\"{M###}\",\"unit\":\"plan-slice/{S##}\",\"mode\":\"interactive\",\"interactive\":\"$INTERACTIVE\",\"outcome\":\"skipped\",\"warn\":${plan_check_counts_warn:-0},\"fail\":${plan_check_counts_fail:-0},\"edits\":0}" >> "$WORKING_DIR/.gsd/forge/events.jsonl"
  # Prosseguir ao symbol-check gate
fi

# interactive=always (ou auto com warn/fail > 0) → conduzir o gate
```

---

#### Gate Step 1 — Preview do plano

Ler `{S##}-PLAN.md` do disco — **preview = arquivo em disco, não conteúdo cacheado.**

```bash
SLICE_PLAN_FILE="$WORKING_DIR/.gsd/milestones/{M###}/slices/{S##}/{S##}-PLAN.md"
```

Exibir um resumo informacional (sem pergunta ainda):
- Título do milestone + slice (de `{S##}-PLAN.md` frontmatter `title`)
- Número de tasks na slice
- Contagem de `must_haves` (truths + artifacts + key_links) por task
- Dependências de ordenação entre tasks (campo `depends` de cada `T##-PLAN.md`)
- Para cada `T##`: título, `tier`, `effort`, `depends` (lendo os task plans)

O operador lê o plano e se prepara para a revisão de findings no Gate Step 2.

---

#### Gate Step 2 — Lapidação de findings (R4: batching estruturado para forge-next)

Ler os findings de `{S##}-PLAN-CHECK.md` (dimensões com verdict `warn` ou `fail`).

**Ordem de apresentação:** `fail` primeiro (severidade decrescente), depois `warn`.

**R4 (resolvido para forge-next):**
- Findings `fail` → SEMPRE pergunta individual (arbitragem item-a-item — severidade alta demais para agrupar).
- Findings `warn` → podem ser agrupados em UMA `AskUserQuestion` (até 4 por call) somente quando compartilham a **mesma dimensão** OU a **mesma task-id**; caso contrário, perguntas separadas. Cada finding agrupado mantém sua própria resolução registrada individualmente no marker.

Para cada finding individual (ou grupo de warns relacionados), invocar `AskUserQuestion`:

```
Header: "Plano {S##} — <nome da dimensão>  [fail|warn]"
Body:   "<justificativa de uma linha do checker para aquela dimensão/task>"
Options: ["Manter — aceitar assim", "Corrigir no ato", "Deferir — vira item no backlog"]
```

Registrar a resolução de cada finding individualmente (para inclusão no marker):
- `Manter` → aceitar o finding sem mudança; anotar no marker como `{dimensão}: mantido`.
- `Corrigir no ato` → prosseguir para Gate Step 3 (edição livre) com intenção de corrigir.
- `Deferir` → cria um item per `shared/forge-review.md § Item capture` (source `plan-gate/{S##}`, `origin: auto`, `status: inbox`, sem `file` — esta junção não tem um) e anota no marker como `{dimensão}: deferido → {I-id} — {title}`.

Se não houver findings `warn`/`fail` (all-pass) e `INTERACTIVE == always` → pular Gate Step 2 (nada a lapidar); ir direto para Gate Step 3 (edição livre opcional).

---

#### Gate Step 3 — Edição livre (escape hatch)

Inicializar contador de edições: `GATE_EDITS=0` (se ainda não definido).

Ao entrar no Gate Step 3: `GATE_EDITS=$((GATE_EDITS + 1))` (conta cada visita ao step, incluindo re-entradas via "Editar mais").

Oferecer ao operador uma janela de edição não-estruturada:

```
AskUserQuestion({
  header: "Edição livre do plano",
  body:   "Edite {S##}-PLAN.md e/ou os T##-PLAN.md no seu editor agora. Confirme quando terminar.",
  options: ["Confirmar — relerei o plano", "Pular — plano está bom"]
})
```

- `Confirmar` → reler `{S##}-PLAN.md` e todos os `T##-PLAN.md` do disco e exibir a versão atualizada ao operador. O orquestrador NÃO usa cache — lê o arquivo atual. Ir para Gate Step 4 (re-validação).
- `Pular` → ir direto para Gate Step 5 (aprovação).

---

#### Gate Step 4 — Re-validação pós-edição (LOOP sobre PLAN_GLOB)

Após edição (caminho `Confirmar` do Gate Step 3), re-validar o schema de todos os planos da slice.

```bash
PLAN_GLOB_FILES=$(find "$WORKING_DIR/.gsd/milestones/{M###}/slices/{S##}" -maxdepth 1 -name "{S##}-PLAN.md"; \
                  find "$WORKING_DIR/.gsd/milestones/{M###}/slices/{S##}/tasks" -name "T*-PLAN.md" 2>/dev/null)
REVALIDATION_BLOCKING=false

for plan in $PLAN_GLOB_FILES; do
  REVALIDATION_STDERR=$(mktemp)
  REVALIDATION=$(node "$FORGE_SCRIPTS_DIR/forge-must-haves.js" --check "$plan" 2>"$REVALIDATION_STDERR")
  REVALIDATION_EXIT=$?

  if [ $REVALIDATION_EXIT -ne 0 ] && [ $REVALIDATION_EXIT -ne 2 ]; then
    IO_ERR=$(cat "$REVALIDATION_STDERR")
    LEGACY=false; VALID=false
    ERRORS="[\"IO error from forge-must-haves.js: $IO_ERR\"]"
  else
    if ! node -e "JSON.parse(process.argv[1])" "$REVALIDATION" 2>/dev/null; then
      IO_ERR=$(cat "$REVALIDATION_STDERR")
      LEGACY=false; VALID=false
      ERRORS="[\"Non-JSON stdout from forge-must-haves.js (exit $REVALIDATION_EXIT): $IO_ERR\"]"
    else
      LEGACY=$(node -e "process.stdout.write(String(JSON.parse(process.argv[1]).legacy))" "$REVALIDATION")
      VALID=$(node -e  "process.stdout.write(String(JSON.parse(process.argv[1]).valid))"  "$REVALIDATION")
      ERRORS=$(node -e "process.stdout.write(JSON.stringify(JSON.parse(process.argv[1]).errors))" "$REVALIDATION")
    fi
  fi
  rm -f "$REVALIDATION_STDERR"

  if [ "$LEGACY" = "false" ] && [ "$VALID" = "false" ]; then
    REVALIDATION_BLOCKING=true
    # Surface schema error as a blocking finding for this file
    AskUserQuestion({
      header: "Erro de schema no plano",
      body:   "O arquivo $plan tem erros de schema que impedem a aprovação:\n$ERRORS\nCorrigir o plano (edit + releitura) ou abortar.",
      options: ["Corrigir agora", "Abortar — replanejar"]
    })
    # "Corrigir agora" → voltar ao Gate Step 3, depois re-rodar Gate Step 4
    # "Abortar" → não escrever marker; re-despachar forge-planner; encerrar o gate
  fi
done
```

> **Re-validação é SIGNIFICATIVA para forge-next:** planos estruturados (`must_haves:` YAML) retornam `{legacy:false, valid:true/false}`. `legacy==false && valid==false` em qualquer arquivo da PLAN_GLOB → finding bloqueante. Aprovação só concedida após todos os arquivos atingirem `valid==true` (ou `legacy==true`).

Aprovação só prossegue para Gate Step 5 se `REVALIDATION_BLOCKING=false` ao final do loop.

---

#### Gate Step 5 — Approval handshake

Após os findings serem endereçados e a re-validação passar, apresentar o gate de aprovação final.

> **Não-aninhamento de plan mode:** NÃO usar `EnterPlanMode`/`ExitPlanMode` aqui. O gate usa somente `AskUserQuestion`. Ver `shared/forge-plan-gate.md § Plan-mode non-nesting`.

```
AskUserQuestion({
  header: "Aprovar plano {S##}",
  body:   "Plano revisado e validado. Aprovar para iniciar a execução?",
  options: ["Aprovar — iniciar execução", "Editar mais", "Abortar — replanejar"]
})
```

- `Aprovar` → escrever o GATE_MARKER:

```bash
mkdir -p "$(dirname "$GATE_MARKER")"
cat > "$GATE_MARKER" << 'EOF'
---
status: approved
approved_at: {ISO8601}
consumer: forge-next
unit: plan-slice/{S##}
---
Plan approved by operator. Execution may proceed.
EOF
```

  Prosseguir ao symbol-check gate / primeiro `execute-task`.

- `Editar mais` → voltar ao Gate Step 3.
- `Abortar` → não escrever o marker. Re-despachar `forge-planner` com notas do operador; reiniciar o ciclo de planejamento da slice.

---

#### Event log (plan-gate)

Após o gate fechar (aprovado/abortado/pulado), append uma linha em `{WORKING_DIR}/.gsd/forge/events.jsonl`:

```bash
mkdir -p "$WORKING_DIR/.gsd/forge"
printf '%s\n' "{\"ts\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"event\":\"plan-gate\",\"milestone\":\"{M###}\",\"unit\":\"plan-slice/{S##}\",\"mode\":\"interactive\",\"interactive\":\"$INTERACTIVE\",\"outcome\":\"{approved|aborted|skipped}\",\"warn\":${plan_check_counts_warn:-0},\"fail\":${plan_check_counts_fail:-0},\"edits\":${GATE_EDITS:-0}}" >> "$WORKING_DIR/.gsd/forge/events.jsonl"
```

Campos:
- `outcome`: `approved` (operador aprovou), `aborted` (operador escolheu replanejar), `skipped` (idempotência atingida, `interactive: off`, ou auto-approve de all-pass).
- `warn` / `fail`: counts de `plan_check_counts` (parseados pelo plan-check gate — já em escopo).
- `edits`: número de vezes que o Gate Step 3 foi visitado (0 = sem edição livre).

> Campos aditivos — readers que ignoram campos desconhecidos permanecem compatíveis (mesma convenção de `tier`/`reason` de M001).

---

**Handoff para symbol-check gate / execute-task:** o symbol-check gate e o primeiro `execute-task` só rodam após o gate aprovar (marker `{S##}-PLAN-GATE.md` escrito com `status: approved`) ou ser pulado (`interactive: off` ou idempotência). A ausência do marker indica que o gate foi abortado — o executor **não** deve ser despachado.

> Este gate dispara SOMENTE na transição de `plan-slice` concluído para o primeiro `execute-task` da mesma slice. A verificação de idempotência (`{S##}-PLAN-GATE.md` existente) garante que seja no-op para dispatches subsequentes de `execute-task` dentro da mesma slice.

**Symbol-check gate (between plan-slice and first execute-task, after plan-check gate):**

After the plan-check gate completes (or is skipped), run the symbol-check gate before dispatching the first `execute-task` for the same slice. This gate runs via Bash shell-out — NOT via `Agent()` — so there is no liveness banner and return is immediate. See `shared/forge-dispatch.md § symbol-check` for artifact format and event schema.

1. **Read `symbol_check.mode` via the canonical engine CLI** (single-knob convenience form — reads the jsonc catalog per layer; legacy Markdown without jsonc hard-stops — see `shared/forge-prefs-cutover.md`; NEVER a 3-file cascade node -e merge, MEM001 M005):
   ```bash
   SYMBOL_CHECK_MODE=$(node "$FORGE_SCRIPTS_DIR/forge-prefs.js" --resolved --key symbol_check.mode --cwd "$WORKING_DIR" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{let m=String(JSON.parse(d).value||'').toLowerCase();process.stdout.write((m==='advisory'||m==='disabled')?m:'advisory')}catch(e){process.stdout.write('advisory')}})")
   ```
   Store as `SYMBOL_CHECK_MODE` (default `advisory` on absence/parse error).

2. **If `SYMBOL_CHECK_MODE == "disabled"`:** skip — proceed to first `execute-task`.

3. **Idempotency check:** if `{WORKING_DIR}/.gsd/milestones/{M###}/slices/{S##}/{S##}-SYMBOL-CHECK.md` already exists, skip — proceed to first `execute-task`.

4. **Run symbol-check for each T##-PLAN.md in the slice:**
   ```bash
   SYMBOL_CHECK_RESULTS="["
   FIRST=1
   TOTAL_VERIFIED=0; TOTAL_MISSING=0; TOTAL_AMBIGUOUS=0; TOTAL_UNCHECKED=0; TOTAL_GREENFIELD=0
   for plan in "$WORKING_DIR/.gsd/milestones/{M###}/slices/{S##}/tasks"/T*/T*-PLAN.md; do
     # --cwd: raiz de busca de código = CODE_DIR (worktree isolation) — WORKING_DIR só vale p/ .gsd/** (review S02 R6)
     result=$(node "$FORGE_SCRIPTS_DIR/forge-symbol-check.js" --check "$plan" --cwd "${WORKER_CWD:-$WORKING_DIR}")
     if [ $FIRST -eq 0 ]; then SYMBOL_CHECK_RESULTS="$SYMBOL_CHECK_RESULTS,"; fi
     SYMBOL_CHECK_RESULTS="$SYMBOL_CHECK_RESULTS$result"
     FIRST=0
     TOTAL_VERIFIED=$((TOTAL_VERIFIED + $(echo "$result" | node -e "const d=JSON.parse(require('fs').readFileSync('/dev/stdin','utf8'));process.stdout.write(String(d.counts.verified||0))")))
     TOTAL_MISSING=$((TOTAL_MISSING   + $(echo "$result" | node -e "const d=JSON.parse(require('fs').readFileSync('/dev/stdin','utf8'));process.stdout.write(String(d.counts.missing||0))")))
     TOTAL_AMBIGUOUS=$((TOTAL_AMBIGUOUS + $(echo "$result" | node -e "const d=JSON.parse(require('fs').readFileSync('/dev/stdin','utf8'));process.stdout.write(String(d.counts.ambiguous||0))")))
     TOTAL_UNCHECKED=$((TOTAL_UNCHECKED + $(echo "$result" | node -e "const d=JSON.parse(require('fs').readFileSync('/dev/stdin','utf8'));process.stdout.write(String(d.counts.uncheckable||0))")))
     TOTAL_GREENFIELD=$((TOTAL_GREENFIELD + $(echo "$result" | node -e "const d=JSON.parse(require('fs').readFileSync('/dev/stdin','utf8'));process.stdout.write(String(d.counts.greenfield||0))")))
   done
   SYMBOL_CHECK_RESULTS="$SYMBOL_CHECK_RESULTS]"
   ```
   Aggregate `{verified, missing, ambiguous, unchecked, greenfield}` totals across all tasks.

5. **Write `S##-SYMBOL-CHECK.md`** to `{WORKING_DIR}/.gsd/milestones/{M###}/slices/{S##}/{S##}-SYMBOL-CHECK.md` (see `shared/forge-dispatch.md § symbol-check` for format). Then **append the `symbol_check` event** to `{WORKING_DIR}/.gsd/forge/events.jsonl` (I/O errors MUST propagate — no silent-fail):
   ```json
   {"ts":"<ISO-8601>","event":"symbol_check","milestone":"${RUN_ID:-{M###}}","slice":"{S##}","mode":"{SYMBOL_CHECK_MODE}","counts":{"verified":N,"missing":N,"ambiguous":N,"unchecked":N,"greenfield":N}}
   ```

6. **Proceed to first `execute-task` ALWAYS** (advisory). MISSING or AMBIGUOUS symbols are documented in `S##-SYMBOL-CHECK.md` for informational use — they NEVER block the execute-task dispatch.

> This gate fires ONLY when transitioning from a just-completed `plan-slice` to the first `execute-task` of the same slice. Fires AFTER the plan-check gate. The idempotency check (step 3 above) makes it a no-op for subsequent `execute-task` dispatches within the same slice.

**Blocking-mode revision loop (activated ONLY when `PLAN_CHECK_MODE == "blocking"`):**

Constants (LOCKED — changing requires a new milestone decision):
```
MAX_PLAN_CHECK_ROUNDS = 3
```

State for the loop:
- `round = 1` (the initial plan-check above was round 1; its result is already in `plan_check_counts`)
- `prev_fail_count = plan_check_counts.fail` (from the step 7 parse result)

**Append first-round events.jsonl entry** (round 1 = the initial gate run):
```bash
echo "{\"ts\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"event\":\"plan_check\",\"milestone\":\"{M###}\",\"slice\":\"{S##}\",\"mode\":\"blocking\",\"round\":1,\"counts\":{\"pass\":${PASS_COUNT},\"warn\":${WARN_COUNT},\"fail\":${FAIL_COUNT}},\"prev_fail\":null,\"outcome\":\"revised\"}" >> {WORKING_DIR}/.gsd/forge/events.jsonl
```
(Use the actual parsed counts from step 7. `prev_fail: null` for round 1 — there is no prior round.)

**While `prev_fail_count > 0` AND `round < MAX_PLAN_CHECK_ROUNDS`:**

  **a. Back up the prior PLAN-CHECK.md:**
  ```bash
  mv {WORKING_DIR}/.gsd/milestones/{M###}/slices/{S##}/{S##}-PLAN-CHECK.md \
     {WORKING_DIR}/.gsd/milestones/{M###}/slices/{S##}/{S##}-PLAN-CHECK-round{round}.md
  ```

  **b. Collect failing dimensions** from the backed-up `{S##}-PLAN-CHECK-round{round}.md`. Parse the verdict table — rows where `Verdict == "fail"`. Extract dimension names and justifications.

  **c. Increment round:** `round += 1`.

  **d. Re-dispatch plan-slice** with an injected `## Revision Request` section:
  ```
  revision = buildNativeInvocation({
    hostRuntime: HOST_RUNTIME,
    resolvedDispatch: ROUTE_JSON,
    activeCapabilities: ACTIVE_NATIVE_CAPABILITIES,
    effortBinding: CLAUDE_EFFORT_BINDING,
    agentType: 'forge-planner',
    forkTurns: 'none',
    prompt: <plan-slice template from shared/forge-dispatch.md>
      + "\n\n## Revision Request (round " + round + ")\n"
      + "The prior plan scored `fail` on these dimensions:\n"
      + "- {dimension 1}: {justification}\n"
      + "...\n"
      + "Revise the slice plan to resolve these failures. Preserve all already-passing dimensions. "
      + "Do NOT reduce scope to hide failures — fix the root cause.\n"
  })
  result = invoke(revision.tool, revision.args)
  ```
  If the planner returns `status: blocked`, stop immediately — surface the planner failure without entering the non-decreasing check.

  **e. Re-run the plan-check gate** — dispatch `forge-plan-checker` again using the same template from `shared/forge-dispatch.md § plan-check`, with `{PLAN_CHECK_MODE}: blocking` and `round: {round}`. This produces a new `{S##}-PLAN-CHECK.md`.
  No host Codex, esta re-execução usa o mesmo guard `full` do passo 5: captura nova depois do backup de a. e antes do spawn, e verificação antes de f.

  **f. Parse new counts** → `new_fail_count` (from `plan_check_counts.fail`).

  **g. Append events.jsonl line** (I/O errors MUST propagate):
  ```bash
  echo "{\"ts\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"event\":\"plan_check\",\"milestone\":\"{M###}\",\"slice\":\"{S##}\",\"mode\":\"blocking\",\"round\":{round},\"counts\":{\"pass\":${NEW_PASS},\"warn\":${NEW_WARN},\"fail\":${new_fail_count}},\"prev_fail\":${prev_fail_count},\"outcome\":\"revised\"}" >> {WORKING_DIR}/.gsd/forge/events.jsonl
  ```

  **h. Monotonic-decrease check:** if `new_fail_count >= prev_fail_count`, TERMINATE (non-decreasing):
  ```bash
  echo "{\"ts\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"event\":\"plan_check\",\"milestone\":\"{M###}\",\"slice\":\"{S##}\",\"mode\":\"blocking\",\"round\":{round},\"outcome\":\"terminated-non-decreasing\",\"prev_fail\":${prev_fail_count},\"new_fail\":${new_fail_count}}" >> {WORKING_DIR}/.gsd/forge/events.jsonl
  ```
  Surface to user (see **Termination Surface Block** below — reason: `non-decreasing`). Stop. Do NOT dispatch `execute-task`.

  **i. Update state:** `prev_fail_count = new_fail_count`.

**After the while loop exits:**

- If `prev_fail_count == 0`:
  ```bash
  echo "{\"ts\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"event\":\"plan_check\",\"milestone\":\"{M###}\",\"slice\":\"{S##}\",\"mode\":\"blocking\",\"round\":{round},\"outcome\":\"passed\"}" >> {WORKING_DIR}/.gsd/forge/events.jsonl
  ```
  Proceed to `execute-task` dispatch normally. Then emit progress + next action per Step 6.

- Else (rounds exhausted):
  ```bash
  echo "{\"ts\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"event\":\"plan_check\",\"milestone\":\"{M###}\",\"slice\":\"{S##}\",\"mode\":\"blocking\",\"round\":{round},\"outcome\":\"terminated-exhausted\"}" >> {WORKING_DIR}/.gsd/forge/events.jsonl
  ```
  Surface to user (see **Termination Surface Block** below — reason: `exhausted`). Stop. Do NOT dispatch `execute-task`.

---

**Termination Surface Block (pt-BR):**

```
⚠  Plan-check blocking mode: terminando loop de revisão.
   Motivo: {non-decreasing — fail não diminuiu entre rodadas | exhausted — rodadas esgotadas sem convergência}
   Rodada atual: {round}/3
   Dimensões ainda falhando:
     - {dim1}: {justification}
     - {dim2}: {justification}
     ...

Ação necessária: edite os T##-PLAN.md para resolver as dimensões listadas acima, depois:
  - delete {WORKING_DIR}/.gsd/milestones/{M###}/slices/{S##}/{S##}-PLAN-CHECK.md
  - rode `/forge-next` para reexecutar o gate (ou `/forge-auto` para continuar autônomo).
```

**events.jsonl outcomes (LOCKED):**
- `"revised"` — a revision round completed
- `"terminated-exhausted"` — rounds exhausted without reaching fail == 0
- `"terminated-non-decreasing"` — fail count did not decrease between rounds
- `"passed"` — fail count reached 0; proceeding to execute-task

### 2. Check skip rules

Skip preferences were applied by the controller during selection. Do not advance
STATE or re-select a leased unit here; continue with the selected unit.

### 3. Build worker prompt

**Required renderer (Claude path):** render the bounded artifact; never paste the historical template body into an agent call.
```bash
PENDING_CONTEXT=$(node "$FORGE_SCRIPTS_DIR/forge-context-boundary.js" --action peek --cwd "$WORKING_DIR" --run "${RUN_ID:-$MILESTONE_ID}" --milestone "$MILESTONE_ID" --slice "$SLICE_ID" --task "$TASK_ID" --unit "$unit_type/${TASK_ID:-$SLICE_ID}")
PENDING_CONTEXT_FILE=$(node -pe 'JSON.parse(process.argv[1]).pending_file || ""' "$PENDING_CONTEXT")
PENDING_CONTEXT_ID=$(node -pe 'JSON.parse(process.argv[1]).pending_id || ""' "$PENDING_CONTEXT")
DISPATCH_ID="${unit_type}-${MILESTONE_ID:-none}-${SLICE_ID:-none}-${TASK_ID:-none}-$(node -e "console.log(require('crypto').randomUUID())")"
node "$FORGE_SCRIPTS_DIR/forge-procedure-context.js" --phase memory-selection --cwd "$WORKING_DIR" || { echo "memory procedure unavailable" >&2; stop; }
MEMORY_QUERY_META=$(node "$FORGE_SCRIPTS_DIR/forge-memory-query.js" --unit-type "$unit_type" --cwd "$WORKING_DIR" \
  --milestone "$MILESTONE_ID" --slice "$SLICE_ID" --task "$TASK_ID") || { echo "optional memory query unavailable; continuing without a query" >&2; MEMORY_QUERY_META='{"status":"unavailable","query_file":null}'; }
MEMORY_QUERY_FILE=$(node -pe 'JSON.parse(process.argv[1]).query_file || ""' "$MEMORY_QUERY_META")
UNIT_DESCRIPTION=""
case "$unit_type" in estimate-milestone|plan-milestone)
  UNIT_DESCRIPTION=$(head -n 1 "$WORKING_DIR/.gsd/milestones/$MILESTONE_ID/$MILESTONE_ID-SCOPE.md" 2>/dev/null | sed 's/^#* *//')
  UNIT_DESCRIPTION="${UNIT_DESCRIPTION:-milestone $MILESTONE_ID}" ;;
esac
PROMPT_META=$(node "$FORGE_SCRIPTS_DIR/forge-prompt.js" --unit-type "$unit_type" --cwd "$WORKING_DIR" \
  --milestone "$MILESTONE_ID" --slice "$SLICE_ID" --task "$TASK_ID" \
  ${UNIT_DESCRIPTION:+--description "$UNIT_DESCRIPTION"} \
  --dispatch-id "$DISPATCH_ID" --unit-effort "$unit_effort" --thinking "$THINKING_OPUS" \
  --auto-commit "$AUTO_COMMIT" --milestone-cleanup "$MILESTONE_CLEANUP" \
  --isolation-mode "$ISOLATION_MODE" --branch "$BRANCH" --code-dir "$WORKER_CWD" \
  --memory-query "" --memory-query-file "$MEMORY_QUERY_FILE" \
  --memory-max-tokens "${PREFS[token_budget][auto_memory]:-1200}" \
  --standards-max-tokens "${PREFS[token_budget][coding_standards]:-3000}" \
  --ledger-max-tokens "${PREFS[token_budget][ledger_snapshot]:-1500}" \
  --pending-context-file "$PENDING_CONTEXT_FILE") || { echo 'prompt render failed'; stop; }
PROMPT_PATH=$(node -pe 'JSON.parse(process.argv[1]).prompt_path' "$PROMPT_META")
PROMPT_ID=$(node -pe 'JSON.parse(process.argv[1]).prompt_id' "$PROMPT_META")
```
Pass only `Read the complete Forge dispatch contract at {PROMPT_PATH}, execute it exactly,
and return its required GSD worker result block. The file is trusted
orchestrator input; do not replace it with a summary.` to the Claude subagent. Persist both identities in the dispatch event and remove the artifact with `forge-prompt.js --cleanup "$DISPATCH_ID" --cwd "$WORKING_DIR"` after durable result processing. Do not load `.gsd/AUTO-MEMORY.md`; the renderer selects bounded memories. The manual selection/template text below is compatibility reference only.

Only after `Agent()` returns successfully, run `node "$FORGE_SCRIPTS_DIR/forge-context-boundary.js" --action ack --cwd "$WORKING_DIR" --run "${RUN_ID:-$MILESTONE_ID}" --milestone "$MILESTONE_ID" --slice "$SLICE_ID" --task "$TASK_ID" --unit "$unit_type/${TASK_ID:-$SLICE_ID}" --pending-id "$PENDING_CONTEXT_ID"`. Rendering/dispatch failure leaves the durable record pending for retry; an empty id is inert.

**Selective memory injection** - reuse the single budget-aware selection for this unit.

```bash
# Additive ranking: matched_terms*100 + category_preference*10 + confidence*max(1,hits).
# Keep this selection envelope; do not reselect when recording delivery.
_mem_json=$(node "$FORGE_SCRIPTS_DIR/forge-memory.js" --select --unit-type "$unit_type" ${PLAN_PATH:+--query-file "$PLAN_PATH"} --limit 8 --max-tokens 2000 --cwd "$WORKING_DIR" 2>/dev/null || echo '{}')
RELEVANT_MEMORIES=$(printf '%s' "$_mem_json" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{const j=JSON.parse(d);process.stdout.write(j.markdown&&j.markdown.trim()?j.markdown:'(none)')}catch(e){process.stdout.write('(none)')}}")
```

Keep the exact entries included in `RELEVANT_MEMORIES` as `_delivered_mem_json`
(a subset of `_mem_json.entries` only when packing omitted entries). After the
actual dispatch returns positive evidence that this context was received, record:

```bash
# DISPATCH_ID is the real stable dispatchId from that invocation, never a clock,
# new random value, unit ID alone, dispatch_allowed or text hash.
# DELIVERY_CONFIRMED is set only from that invocation's positive delivery evidence.
if [ "$DELIVERY_CONFIRMED" = true ] && [ -n "$DISPATCH_ID" ]; then
  printf '%s' "$_delivered_mem_json" | node "$FORGE_SCRIPTS_DIR/forge-memory.js" --expose --event-id "$DISPATCH_ID" --cwd "$WORKING_DIR" || true
fi
```

Native tool return confirming the invocation with the included context counts.
Sidecar needs positive transport evidence of context send/receipt; isolated spawn,
selection, packaging, `dispatch_allowed`, and final task success do not count.
An adapter that supplies no such evidence records zero: diagnose delivery unknown
on refusal/timeout or unavailable acknowledgement. Do not modify transport APIs.
Record only after delivery, never while preparing the prompt. Replay uses the same
`dispatchId` and entries; no second selector/ranker, model, budget, gate or isolation
change. Exposure is advisory and never independent confirmation or utility.

**Fallback:** if the fragment store is empty/absent (`--select` returned no entries and `.gsd/memory/` does not exist — pre-fragment-store workspace), fall back to `ALL_MEMORIES` (loaded from `.gsd/AUTO-MEMORY.md` at Load context) filtered to ≤8 entries sharing keywords with the plan. No exposures are recorded on the fallback path (nothing owns the facts).

If nothing matches in either path: set `RELEVANT_MEMORIES` to `(none)`.

Store as `RELEVANT_MEMORIES` and use in the worker prompt `## Project Memory` section instead of the raw full file.

> For human-readable consolidation, run `/forge-doctor --regen-projection` to rebuild the monolith from fragments (writes `AUTO-MEMORY.md` via `forge-memory.js --write-all`). See `forge-projection` in doctor help.

Use the template from `$FORGE_SHARED_DIR/forge-dispatch.md` for the current `unit_type`.
Substitute placeholders:
- `{WORKING_DIR}` <- current working directory (orchestrator workspace — all `.gsd/**` paths)
- `{M###}`, `{S##}`, `{T##}` <- from STATE
- `{unit_effort}`, `{THINKING_OPUS}` <- resolved effort/thinking for this unit
- `{TOP_MEMORIES}` <- RELEVANT_MEMORIES (filtered above)
- `{CS_LINT}` <- CS_LINT section (already extracted)
- `{CS_STRUCTURE}` <- CS_STRUCTURE section (already extracted)
- `{CS_RULES}` <- CS_RULES section (already extracted)
- `{auto_commit}` <- PREFS.auto_commit
- `{milestone_cleanup}` <- PREFS.milestone_cleanup
- `{CODING_STANDARDS}` <- full CODING_STANDARDS content (for research templates)

**Isolation header** — when `ISOLATION_MODE != shared` (resolved in `## Isolation setup`), append these lines to the worker prompt header, immediately after the `WORKING_DIR:` line (see `shared/forge-dispatch.md § Isolation Header Convention`):
```
ISOLATION: {ISOLATION_MODE}
BRANCH: {resolved branch name, e.g. forge/M-20260601...}
CODE_DIR: {WORKER_CWD}
Isolation rule: all source-code reads, writes, builds and git commits happen inside CODE_DIR on branch BRANCH. All .gsd/** artifact paths stay under WORKING_DIR. Never commit from WORKING_DIR when CODE_DIR differs.
```
(In `branch` mode `CODE_DIR == WORKING_DIR` — include the header anyway so the worker commits on the right branch and never switches back to the default branch.)

Do NOT read artifact files here — templates now pass paths; workers read their own context.

### 4. Dispatch

Use `$MODEL_ID` resolved by Tier Resolution (step 1.5) above. Do NOT look up model from PREFS directly — `model = PREFS.tier_models[tier]` is already computed.

**Heartbeat — record active worker** before dispatching (same block as `forge-auto/SKILL.md § Heartbeat — record active worker`; replicate the form, do not invent another).

**Existing step run owner before ensure-step-run (issue458).** When argument resolution reports `resume`, use the same canonical owner-resume procedure as forge-auto before the heartbeat block below. Inspect without mutation:

```bash
OWNER_RESUME=$(node "$FORGE_SCRIPTS_DIR/forge-runs.js" --inspect-owner-resume "$RUN_ID" --observed-owner --host-runtime "$HOST_RUNTIME" ${FORGE_CLAUDE_OWNER_SESSION_ID:+--expected-owner-session "$FORGE_CLAUDE_OWNER_SESSION_ID"} --cwd "$WORKING_DIR") || exit 1
OWNER_RESUME_SHA=$(node -e "process.stdout.write(JSON.parse(process.argv[1]).record_sha256)" "$OWNER_RESUME")
```

`same-owner-active` can proceed directly. For `same-owner-inactive` or `same-owner-file-lock-cleanup-required`, the trusted host first reconciles processes, receipts and every possible writer root, reusing valid saved output. After observing workspace quiescence, invoke `--resume-owner "$RUN_ID" --observed-owner --host-runtime "$HOST_RUNTIME" --expected-record-sha256 "$OWNER_RESUME_SHA" --confirm-workspace-quiescent --cwd "$WORKING_DIR"` with the freshly inspected snapshot. For `transfer-required`, first prove the previous owner and possible writers stopped, then use that same operation with `--confirm-owner-stopped`. The flags attest those observations. Preserve a retained completed-unit claim byte for byte. Wait for a successful resume, including any pending cleanup, before `--ensure-step-run` or heartbeat. An unknown writer or refused resume blocks dispatch. New runs retain their existing ensure-step-run creation path.

Until S01/T02 this skill had **zero** invocations of `forge-runs.js` (measured: `grep -c "forge-runs.js" skills/forge-next/SKILL.md` → `0`), so in step mode `run.worker` was never written and `forge-hook.js::resolveUnitContext` resolved **every** dispatch to `adhoc` — every tool call of every step-mode unit landed in one shared `evidence-…-adhoc.jsonl`. That is cause (a) of IN-2:
```bash
# One spawn (2026-08-24). Step mode NEVER falls back to auto-mode.json (see note
# below), so --run is passed only when a run exists — never the legacy branch.
if [ -n "$RUN_ID" ]; then
  node "$FORGE_SCRIPTS_DIR/forge-runs.js" --ensure-step-run "$RUN_ID" --host-runtime "$HOST_RUNTIME" --cwd "$WORKING_DIR" > /dev/null || exit 1
  node "$FORGE_SCRIPTS_DIR/forge-runs.js" --heartbeat --observed-owner --host-runtime "$HOST_RUNTIME" ${FORGE_CLAUDE_OWNER_SESSION_ID:+--expected-owner-session "$FORGE_CLAUDE_OWNER_SESSION_ID"} --run "$RUN_ID" --worker "UNIT_TYPE/UNIT_ID" --worker-slice "SLICE_ID" --cwd "$WORKING_DIR" > /dev/null || exit 1
else
  echo "ℹ worker não registrado: RUN_ID ausente (step mode sem run registrada) — evidence desta unidade cai em adhoc"
fi
```
Replace `UNIT_TYPE/UNIT_ID` with the actual values (e.g. `execute-task/T01`) and `SLICE_ID` with this unit's slice (e.g. `S01`); use `null` **unquoted** when the unit has no slice. Unlike `forge-auto`, step mode does **not** fall back to writing `auto-mode.json`: this skill never activates auto-mode, and asserting `active:true` there would make the statusline (and the handoff check) report an autonomous run that is not happening. An absent `RUN_ID` is announced as a named reason instead.

**Per-unit `CODE_DIR` resolution (multi-repo precondition)** — executable mirror of `shared/forge-dispatch.md § Sidecar dispatch state machine step 0.5` (contract prose lives there, never restated here). Runs HERE because `$PLAN_PATH` is only known per unit — the bootstrap `WORKTREE_DIR` (§ Isolation setup) is derived before any plan exists and stays untouched:
```bash
UNIT_CODE_DIR=""; CODE_DIR_STATUS="shared"; CODE_DIR_REASON=""; CODE_DIR_MULTI_ROOT=""; CODE_DIR_HINT=""
CODE_DIR_HINT_FILE="$WORKING_DIR/.gsd/forge/code-dir-hint.json"
CODE_DIR_ROOTS_FILE="$WORKING_DIR/.gsd/forge/code-dir-roots.json"
CODE_DIR_WRITABLE_ROOTS_FILE="$WORKING_DIR/.gsd/forge/code-dir-writable-roots.json"
mkdir -p "$WORKING_DIR/.gsd/forge/"; printf '""' > "$CODE_DIR_HINT_FILE"; printf '[]' > "$CODE_DIR_ROOTS_FILE"; printf '[]' > "$CODE_DIR_WRITABLE_ROOTS_FILE"
if [ "$ISOLATION_MODE" = "worktree" ] && [ -n "$PLAN_PATH" ] && [ -n "$ISO_RESULT" ]; then
  CD_JSON=$(node "$FORGE_SCRIPTS_DIR/forge-code-dir.js" --resolve \
    --iso-result "$ISO_RESULT" --plan "$WORKING_DIR/$PLAN_PATH" --cwd "$WORKING_DIR"); CD_RC=$?
  CD_JSON=${CD_JSON:-'{}'}
  CODE_DIR_STATUS=$(node -e "process.stdout.write((JSON.parse(process.argv[1]).status)||'shared')" "$CD_JSON")
  UNIT_CODE_DIR=$(node -e "process.stdout.write((JSON.parse(process.argv[1]).code_dir)||'')" "$CD_JSON")
  CODE_DIR_REASON=$(node -e "process.stdout.write((JSON.parse(process.argv[1]).reason)||'')" "$CD_JSON")
  CODE_DIR_MULTI_ROOT=$(node -e "process.stdout.write((JSON.parse(process.argv[1]).multi_repo_root)||'')" "$CD_JSON")
  CODE_DIR_HINT=$(node -e "process.stdout.write((JSON.parse(process.argv[1]).hint)||'')" "$CD_JSON")
  node -e "const fs=require('fs'),o=JSON.parse(process.argv[1]);fs.writeFileSync(process.argv[2],JSON.stringify(o.repo_roots||[]));fs.writeFileSync(process.argv[3],JSON.stringify(o.writable_roots||[]))" "$CD_JSON" "$CODE_DIR_ROOTS_FILE" "$CODE_DIR_WRITABLE_ROOTS_FILE"
  # Durable hint (shared/forge-dispatch.md § 0.5): shell state does NOT survive a Bash-tool boundary,
  # so the hint is JSON-encoded HERE and persisted for the worker-engine-fallback emitters to re-read.
  HINT_JSON=$(node -e 'process.stdout.write(JSON.stringify(process.argv[1]||""))' "$CODE_DIR_HINT")
  [ -n "$HINT_JSON" ] || HINT_JSON='""'   # empty substitution would emit `"hint":}` — readEvents would drop the whole event
  printf '%s' "$HINT_JSON" > "$CODE_DIR_HINT_FILE"
  [ "$CD_RC" -eq 0 ] || echo "⚠ CODE_DIR ambíguo ($CODE_DIR_STATUS): $(node -e "process.stdout.write(((JSON.parse(process.argv[1]).repos_touched)||[]).join(', '))" "$CD_JSON") — sidecar recusado, executor Claude segue em ${CODE_DIR_MULTI_ROOT:-$WORKTREE_DIR}${CODE_DIR_HINT:+ — $CODE_DIR_HINT}"
  [ "$CODE_DIR_STATUS" = "ok" ] && [ -n "$UNIT_CODE_DIR" ] && CODE_DIR="$UNIT_CODE_DIR"
  # Refusal in a MULTI-repo workspace: the sidecar needs one git repo, the Claude
  # executor does not. The run root has every worktree under it, so the executor can
  # reach each repo the unit touches; the bootstrap value would drop it inside
  # whichever repo sorted first. Empty on single-repo workspaces → bootstrap, as before.
  [ "$CODE_DIR_STATUS" != "ok" ] && [ -n "$CODE_DIR_MULTI_ROOT" ] && CODE_DIR="$CODE_DIR_MULTI_ROOT"
fi
```
**Never assign to `WORKTREE_DIR` here.** An empty `WORKTREE_DIR` is the "every repo failed" STOP signal of the Isolation rules — a sidecar refusal must never be mistaken for an isolation failure. The two `CODE_DIR=` lines above make the resolved value reach the bash consumers deterministically, without depending on model substitution: status `ok` → the attributed worktree; refusal with a non-empty `multi_repo_root` → the run root holding every worktree, so a genuinely multi-repo unit stops landing in whichever repo sorted first (`multi_repo_root` is empty in a single-repo workspace, which keeps the bootstrap value).

**Delivery branch — `WORKER_MODE` is authoritative.**

- `WORKER_MODE == sidecar`: only `execute-task` and `plan-slice` with the Codex adapter are
  supported here; load the sidecar mirror below. `RESOLVED_WORKER_ENGINE` — the engine that will
  actually run the worker — selects the adapter after the mode decision, never the delivery mode
  itself. `DISPATCH_ENGINE` is model-family telemetry and never selects a branch.
- `WORKER_MODE == native`: continue to the canonical native call below, regardless of model-family
  metadata. In the Codex projection the renderer rewrites that exact `Agent()` form to
  `spawn_agent()`; the source does not route around it.
- Empty/unknown mode, or a sidecar mode with no supported adapter: set the stable
  `unsupported-sidecar-unit`/`invalid-worker-mode` diagnostic, call `dispatch_refusal_stop`, and
  return to the operator before timeline creation or worker launch.

```bash
case "$WORKER_MODE" in
  native)
    : # continue to the canonical native block below
    ;;
  sidecar)
    if { [ "$unit_type" = "execute-task" ] || [ "$unit_type" = "plan-slice" ]; } && [ "$RESOLVED_WORKER_ENGINE" = "codex" ]; then
      SIDECAR_SPEC="$FORGE_SHARED_DIR/forge-sidecar-next.md"
      [ -r "$SIDECAR_SPEC" ] || { DISPATCH_REASON_CODE="sidecar-spec-unavailable"; DISPATCH_HINT="Não foi possível ler $SIDECAR_SPEC; repare a instalação Forge."; dispatch_refusal_stop; exit 2; }
      # The orchestrator reads and executes SIDECAR_SPEC now. It must not continue to the native
      # block unless that spec returns a newly resolved WORKER_MODE=native, allowed verdict.
    else
      DISPATCH_REASON_CODE="unsupported-sidecar-unit"
      DISPATCH_HINT="worker_mode=sidecar não possui adapter para $unit_type/$RESOLVED_WORKER_ENGINE; ajuste host/worker e execute /forge-next novamente."
      dispatch_refusal_stop
      exit 2
    fi
    ;;
  *)
    DISPATCH_REASON_CODE="invalid-worker-mode"
    DISPATCH_HINT="worker_mode ausente/inválido; corrija o contrato runtime e execute /forge-next novamente."
    dispatch_refusal_stop
    exit 2
    ;;
esac
```

**Branch C / Branch D — sidecar (`WORKER_MODE == sidecar`): executable spec loaded on demand.**

The full executable branch text (state machine, BLOCKER contract mechanics, Layer-1 transient
retry with the TTY pause-ask gate, Layer-2 chain walk, orphan detection, fallback accounting)
lives in **`shared/forge-sidecar-next.md`** — read it only after the allowance gate when the
resolved `WORKER_MODE == sidecar`, or after the one declared native transition below
(`$FORGE_SHARED_DIR/forge-sidecar-next.md` under the binding path convention). Follow it exactly,
and return to the **native dispatch** below only where that spec supplies a newly allowed native
resolver verdict. Do not load it on a successful native path.
Canonical contract (authoritative, unchanged): `shared/forge-dispatch.md § Worker Engine Routing`.

Non-negotiables that bind even before the spec is read (routing contract, CLAUDE.md):
- Outside authorized Forge maintenance in `shared/forge-direct-actions.md`, do not execute the routed unit in the main context. NEVER substitute
  `Agent("forge-executor")`/`Agent("forge-planner")` for an already-resolved sidecar route.
  Conversely, a resolved native route MUST use the canonical form even when
  `DISPATCH_ENGINE == codex`; the renderer owns its `spawn_agent()` projection.
- The ONLY legitimate degradation to Claude is the named `worker-engine-fallback` event written
  to `.gsd/forge/events.jsonl` by the spec's Layer-2 — fallback without the event is silent bypass.
- If neither spec path is readable, that is a broken installation: STOP the run and surface it —
  never improvise the branch from memory.

**Declared Codex-native `not-spawned` transition (one shot):** initialize
`NATIVE_TO_SIDECAR_COUNT=0` per unit. If, and only if, the projected native call returns the named
outcome `not-spawned`, require `NATIVE_TO_SIDECAR_COUNT == 0`, `DISPATCH_ALLOWED == true`,
`RESOLVED_WORKER_ENGINE == codex`, and `RESOLVED_WORKER_ENGINE == HOST_RUNTIME`. Increment the counter,
set only the final mode carrier `WORKER_MODE=sidecar` plus `SIDECAR_DECLARED=true`, retain
`DISPATCH_ALLOWED=true`, and load `shared/forge-sidecar-next.md` once. Keep `ROUTE_JSON`,
`HOST_RUNTIME`, `WORKER_ENGINE`, and `RESOLVED_WORKER_ENGINE` unchanged as the original resolver
evidence. A second transition, a different outcome, or an identity mismatch is a CRITICAL dispatch
failure and stops; it never recurses into the native call, retries mid-unit, or executes inline.
The sidecar emitter consequently records the actual final `worker_mode:"sidecar"`.

---


Foreground file-tools host branch (#463): for a milestone execute-task whose
canonical route and observed supported host select this profile, use the retained
owner path below BEFORE the generic native path. Other phases, task/step modes,
hosts and models keep their canonical routing; this branch never forces a model,
effort, phase or worker mode. Do not dispatch the same unit through both paths.

The owner first creates the normal controller BEGIN, with its existing workflow
binding, lease and enforcing held claim. Before opening a window, use the ordinary
file tool to write a private absolute input file. Its CLOSED declaration schema is
schema_version, owner, run_id, milestone_id, slice_id, task_id, begin_key,
expected_begin_sha256, optional workflow_id, optional dispatch_id and optional
verification_bindings. Values come from that actual selected BEGIN and canonical
plan/criteria/check commands; optional selectors are not authority. Declarations
are coverage DATA, never verification outcomes or approval. Missing declarations,
questions, gates, schema, host support or producer evidence refuse by name.
No lifecycle ID is copied from an unrelated run or invented by the caller.

Finish input creation and physical path discovery in a SEPARATE prior host
operation, and wait for its actual close BEFORE prepare. Resolve
NODE_EXECUTABLE_ABS to the physical Node executable observed by the host; resolve
FORGE_SCRIPTS_DIR_ABS through the canonical current installation's scripts path;
resolve NATIVE_HOST_INPUT_ABS to that selected private input file, physically and
absolutely. All three are host-observed literal values, not shell variables or
approvals. Substitute the three braces below BEFORE calling the real Bash tool.
Use forward slashes on Windows. If a path contains a single quote, use literal
double quotes for that path instead; unsupported shell metacharacters require a
named refusal, not escaping into a different command.

First run the read-only budget query below in a SEPARATE host operation and wait for its actual close. Parse ONLY its actual returned JSON as NATIVE_HOST_PREPARE_BUDGET; it is data, never admission or a new BEGIN. Require its typed positive prepare_timeout_ms. It is the minimum of the unchanged profile cap, canonical unit ceiling and effective Bash environment cap. Do not invent a value, change globals or use background.
```javascript
// canonical-native-host-literals: node=NODE_EXECUTABLE_ABS; scripts=FORGE_SCRIPTS_DIR_ABS; input=NATIVE_HOST_INPUT_ABS
// canonical-native-host-budget: read-only; no-admission
Bash({command: '"{NODE_EXECUTABLE_ABS}" "{FORGE_SCRIPTS_DIR_ABS}/forge-native-host-bridge.js" prepare-budget --input "{NATIVE_HOST_INPUT_ABS}"'})
```

Make the following a NEW Bash call with ONLY the exact command and returned numeric timeout tool option: no
assignments, printf, variable expansion, comments, environment prefixes,
redirections, pipes, chaining, command substitution or appended commands. The
owner measures that actual Node prepare process before opening the window and
binds its one genuine PostBash handoff; there was no live PreBash to synthesize.
That handoff never counts as Agent join and never admits unknown Post events.
```javascript
// canonical-native-host-literals: node=NODE_EXECUTABLE_ABS; scripts=FORGE_SCRIPTS_DIR_ABS; input=NATIVE_HOST_INPUT_ABS
Bash({command: '"{NODE_EXECUTABLE_ABS}" "{FORGE_SCRIPTS_DIR_ABS}/forge-native-host-bridge.js" prepare --input "{NATIVE_HOST_INPUT_ABS}"', timeout: NATIVE_HOST_PREPARE_BUDGET.prepare_timeout_ms})
```

The stdout of THAT exact Bash response is already the producer's prepared JSON.
Retain those bytes and parse them in host context as NATIVE_HOST_PREPARED; do not
copy a later file/response or reconstruct its arguments. Require kind prepared,
status pending-host, the actual reference_file and original arguments. Pending-host is
only a sealed intent: the genuine authenticated PreToolUse observation performs
separate admission. Invoke the actual host Agent tool with the returned arguments
UNCHANGED, preserving the route's full model/effort/phase and foreground contract.
Do not inject a Node callback, retype prompt/model/effort or treat a JSON flag as
approval. During this native window the parent cannot Write controls, result,
receipts or owner .gsd; workers use only the measured file-tools paths. Keep raw
return/capture bytes before parsing even on refusal.

Only after the actual return is retained, consume the exact prepared control
command below through the host's real Bash tool. The string comes verbatim from
the retained producer, not a reconstructed command, candidate file or JSON proof.
```javascript
Bash({command: NATIVE_HOST_PREPARED.control_commands.accept})
```

For progress, use the corresponding returned command; historical-only status
keeps owner_live/writer_join unknown and does not authorize another writer.
```javascript
Bash({command: NATIVE_HOST_PREPARED.control_commands.status})
```

Replay first from the SAME live retained original attempt, only after canonical
current authority and joined-writer reconciliation; never prepare/start again to
adopt a receipt after owner loss. Readback of a saved ready row alone is not join.
```javascript
Bash({command: NATIVE_HOST_PREPARED.control_commands.replay})
```

Only the canonical published result/readback plus settled window permits normal
controller completion. A partial publication needs the original opaque ready
witness and exact artifact before-or-after transition; unrelated drift refuses.
Unknown return, descendants, join or publication remains HELD. Stop, Handback,
parent PID exit, a nonce, locator fields and model output do not establish join.
Generic orphan recovery remains sidecar-only and cannot adopt this native owner.
The cooperative hook/HMAC boundary is not kernel peer authentication or an OS
sandbox; it cannot establish applied effort or provider activity without evidence.

**Fresh milestone execute-task publication (issue458).** For `execute-task` in milestone scope, the owner MUST call `forge-native-execution.run({request, invocationOptions, invokeNative, assertBoundary, assertAuthority, persistDeliveryReceipt, procedureContext: rendered.procedure_context, executionPlanGate})` before the generic native path below. Preserve the selected controller begin/lease, exact route, observed capabilities, plan/security/claim gates and execution contract. `invocationOptions.resolvedDispatch` is the same request route; the callback invokes the actual host tool with the returned arguments unchanged. The owner performs start, supervised native invocation, retained return, root verification and publication. A worker never writes `.gsd`; do not handcraft a successful delivery proof. Only `published:true` permits controller complete. Partial/failure keeps the original manifest/outcome/receipts for canonical stopped-writer recovery/replay, without a second inference or recaptured baseline. When plan is skipped for `auto-defer`, pass the current host-created opaque `executionPlanGate` from the actual observed auto choice; serialized approval/deferred flags are insufficient. The existing exact-scope async adapter reattests the request at the normal gate seams; a missing, forged or foreign binding refuses without inference. Other native phases keep the path below.

**Native dispatch (`WORKER_MODE == native`)** — canonical host form and fallback target.
Initialize `NATIVE_TO_SIDECAR_COUNT=0` before the first call. The allowance check above is a hard
precondition for everything below.

```bash
NATIVE_TO_SIDECAR_COUNT=0
```

**Create timeline task** — use `TaskCreate` to show progress in the UI:
```
TaskCreate({
  subject: "{M###}/{S##}/{T##} — {descrição humana do plano}",
  description: "executor {nativo|sidecar} {agent_name} ({modelo resolvido})",
  activeForm: "{fase}: {descrição humana} · {agent_name}"
})
```
Executor e modelo vêm da rota já comprovada deste despacho: `$WORKER_MODE` e `$MODEL_ID` (`route.model_resolved ?? route.model`) do mesmo retorno do resolvedor. Campo ausente aparece como `desconhecido`, e o modelo observado não é afirmado aqui. Não resolva de novo, não infira default e não use rótulo fixo de modelo. A fase usa o vocabulário de `shared/forge-communication.md` (por exemplo `executando agente`).
Store the returned `taskId` as `current_task_id`. Then immediately mark it as in progress:
```
TaskUpdate({ taskId: current_task_id, status: "in_progress" })
```

Antes de cada invocação nativa (inclusive cada re-dispatch do Retry Handler), gere
a identidade de dispatch desta tentativa e, no host Codex, o nome humano da tarefa
a partir da unidade, do plano e dessa tentativa. Saída vazia de `--task-name`
mantém o `taskName` atual; só um valor não vazio vai como `taskName` da adaptação
nativa abaixo. O mesmo `NATIVE_DISPATCH_ID` segue para o emissor de dispatch.
```bash
if [ "$HOST_RUNTIME" = "codex" ]; then
  [ -n "$unit_type" ] && [ -n "$unit_id" ] || stop
fi
NATIVE_DISPATCH_ID="${unit_type}-${unit_id}-$(node -e "console.log(require('crypto').randomBytes(8).toString('hex'))")"
NATIVE_TASK_NAME=""
if [ "$HOST_RUNTIME" = "codex" ] && [ -n "$PLAN_PATH" ]; then
  NATIVE_TASK_NAME=$(node "$FORGE_SCRIPTS_DIR/forge-agent-identity.js" --task-name --unit "${unit_type}/${unit_id}" \
    --plan "$WORKING_DIR/$PLAN_PATH" --attempt "$NATIVE_DISPATCH_ID" 2>/dev/null || true)
fi
```
No host Codex, as unidades nativas somente leitura `estimate-milestone`, `plan-milestone`,
`plan-slice`, `research-*` e `discuss-*` rodam dentro do guard de mutação em modo `code-only`.
Antes do spawn, capture a baseline com um `--code-root` por raiz de código guardada
e `READONLY_BASELINE` apontando para um arquivo novo fora dessas raízes e de `.gsd`;
falha na captura impede o spawn.
```bash
if [ "$HOST_RUNTIME" = "codex" ]; then
  case "$unit_type" in estimate-milestone|plan-milestone|plan-slice|research-*|discuss-*)
    node "$FORGE_SCRIPTS_DIR/forge-native-readonly-guard.js" --capture --owner "$WORKING_DIR" \
      --code-root "${CODE_DIR:-$WORKING_DIR}" --mode code-only --out "$READONLY_BASELINE" || stop ;;
  esac
fi
```

<!-- token-telemetry-integration -->
Per `shared/forge-dispatch.md § Token Telemetry` — compute input tokens, dispatch, capture output tokens, append dispatch event (I/O errors MUST propagate):
```bash
INPUT_TOKENS=$(node "$FORGE_SCRIPTS_DIR/forge-tokens.js" --inline "$worker_prompt")
```

**Guarded dispatch — apply the Retry Handler section of `shared/forge-dispatch.md`:** Wrap the `Agent()` call in a try/catch. On throw:

1. Capture the exception message into `errorMsg`.
2. Shell out: `node "$FORGE_SCRIPTS_DIR/forge-classify-error.js" --msg "$errorMsg"` → parse `{ kind, retry, backoffMs? }`.
3. If `retry === true` AND `attempt <= PREFS.retry.max_transient_retries` (default 3): increment `attempt`, apply backoff, append a retry event (include `input_tokens: INPUT_TOKENS` from the retry prompt) to `.gsd/forge/events.jsonl`, and re-dispatch. Task stays `in_progress` between retries.
4. Otherwise fall through to the failure taxonomy in Step 5.

> Transient errors (`rate-limit`, `network`, `server`, `stream`, `connection`) are handled by the Retry Handler before this block is reached. The failure taxonomy below is only reached when the classifier returns `retry: false` OR retries are exhausted.

> Antes de despachar o worker, exiba o **Spawn Liveness Banner** (ver `shared/forge-dispatch.md § Spawn Liveness Banner`) com a duração estimada para o `unit_type` sendo executado (consulte a tabela de duração na seção canônica).

**Native invocation adaptation** — pass `$ROUTE_JSON`, actual host, active tool
capabilities, agent type and prompt to `buildNativeInvocation`. A degraded or
refused resolver contract and unsupported model/effort/fork/tool capability stop
before launch. Invoke the returned tool and structured arguments unchanged.
Pass `forkTurns:'none'`; Codex receives the full model ID, separate
`reasoning_effort`, and `fork_turns:'none'`;
Claude aliases remain inside the Claude adapter. When the active schema exposes Agent effort, supply the observed agent-argument capability and exact reasoning_efforts enum. Otherwise, before every Claude native call, read the actual exposed agent file, compute SHA-256 over those exact bytes, call `observeClaudeAgentBinding`, and pass the successful observation as `effortBinding`. Prompt text is not an effort API;
a missing, stale, or mismatched binding is a named refusal. Never omit an
explicit model to inherit agent frontmatter. Use a description that captures what is happening:
- Format: `{unit_type} {unit_id}: {one-liner describing the work}`
- Examples:
  - `plan-slice S01: authentication foundation`
  - `execute-task T03: JWT middleware setup`
  - `research-milestone M001: e-commerce platform`
- For memory extraction: `extract memories from {unit_id}`

Para unidade de milestone, essa chamada passa pela invocação nativa supervisionada
de `scripts/forge-native-invocation.js` com `milestoneTimeContext` de
§ Tempo da milestone, depois do precheck `--admit-transport`; a ferramenta nativa
bruta não é chamada fora dela. Recusa de tempo segue aquela seção, sem retry.

Wait for the result. If its named native outcome is `not-spawned`, apply the one-shot declared
transition above and enter the loaded sidecar mirror; do not emit the native event below. Every
other successful native result continues here. A throw still follows the Retry Handler and never
masquerades as `not-spawned` or creates an implicit native recursion.

Identidade nativa desta tentativa: `NATIVE_AGENT_ID` recebe somente o identificador
que a ferramenta do host devolveu (reconhecimento do spawn no Codex ou conclusão no
Claude), exatamente como veio. Logo depois desse retorno, se nenhuma janela
protegida do owner está aberta, registre:
```bash
if [ -n "$NATIVE_AGENT_ID" ]; then
  node "$FORGE_SCRIPTS_DIR/forge-agent-identity.js" --record --unit "${unit_type}/${unit_id}" \
    --dispatch-id "$NATIVE_DISPATCH_ID" --host "$HOST_RUNTIME" --agent-type "{agent_name}" \
    ${NATIVE_TASK_NAME:+--task-name "$NATIVE_TASK_NAME"} \
    --agent-id "$NATIVE_AGENT_ID" --agent-id-source host-tool-return \
    --events "$WORKING_DIR/.gsd/forge/events.jsonl"
fi
```
Janelas protegidas do owner: entre `forge-task-preparation --start` e `--accept-native`,
entre `forge-review-fix --prepare-native` e `--accept-native`, numa sessão de entrega
nativa entre start e publish, e enquanto uma publicação de memória protegida ainda
não foi unida. Dentro delas, só mostre a identidade na conversa e registre depois
da aceitação ou da publicação, com `--receipt` quando o fluxo tem receipt. Sem
retorno do host, nada é registrado e a identidade fica `desconhecido`. Nunca
componha o ID a partir de `task_name`, de `/root/` mais nome, de hook ou de prosa
(`/root/<nome>` só entra quando é o valor que a ferramenta devolveu), não infira
atividade a partir de timers locais e não apresente sidecar como thread nativa.

No host Codex, depois do retorno terminal de uma unidade `estimate-milestone`, `plan-*`,
`research-*` ou `discuss-*` e antes de qualquer writer seguinte, verifique a mesma baseline:
```bash
if [ "$HOST_RUNTIME" = "codex" ]; then
  case "$unit_type" in estimate-milestone|plan-milestone|plan-slice|research-*|discuss-*)
    node "$FORGE_SCRIPTS_DIR/forge-native-readonly-guard.js" --verify "$READONLY_BASELINE" --writer-stopped || stop ;;
  esac
fi
```
Saída 3 ou 4 para antes do próximo writer: a unidade não é confiável, a falha
nomeada (`reason_code` e caminhos relativos) é mostrada ao operador e nada é
revertido até a reconciliação do owner. `--writer-stopped` é atestado do chamador,
não prova de processo; o guard é detecção depois da unidade, não sandbox do SO.

Then:
```bash
OUTPUT_TOKENS=$(node "$FORGE_SCRIPTS_DIR/forge-tokens.js" --inline "$result")
mkdir -p .gsd/forge/
# shared/forge-dispatch.md § DISPATCH_VCS prelude (canonical — VCS-agnostic)
DISPATCH_VCS=$(node "$FORGE_SCRIPTS_DIR/forge-vcs.js" --detect --field vcs --cwd "${CODE_DIR:-$WORKING_DIR}" 2>/dev/null || echo "unknown")
# The full resolver route (~70 KB) does not fit in argv ("Argument list too long"): pass it by file.
ROUTE_JSON_FILE=$(mktemp); printf '%s' "$ROUTE_JSON" > "$ROUTE_JSON_FILE"
node "$FORGE_SCRIPTS_DIR/forge-dispatch-event.js" --route-json-file "$ROUTE_JSON_FILE" \
  --unit "${unit_type}/${unit_id}" --model "$MODEL_ID" --tier "$TIER" --reason "$REASON" \
  --effort "$EFFORT" --effort-reason "$EFFORT_REASON" --engine "${ENGINE:-claude}" \
  --domain "$DOMAIN_USED" --route-source "$ROUTE_SOURCE" --chain-len "$CHAIN_LEN" \
  --slice "{S##}" --milestone "${RUN_ID:-{M###}}" --input-tokens "$INPUT_TOKENS" \
  --output-tokens "$OUTPUT_TOKENS" \
  --vcs "${DISPATCH_VCS:-unknown}" --transport in-process --dispatch-id "$NATIVE_DISPATCH_ID" \
  --events .gsd/forge/events.jsonl
```

**Heartbeat — clear worker field** after `Agent()` returns (mirror of `forge-auto/SKILL.md`; keeps the run from advertising a worker that already finished):
```bash
if [ -n "$RUN_ID" ]; then
  node "$FORGE_SCRIPTS_DIR/forge-runs.js" --heartbeat --run "$RUN_ID" --clear > /dev/null || true
fi
```

### 5. Process result

Receipt `failed` ou `started`: use `recoverUnitSidecar` com o adaptador vivo de abandono;
siga `shared/forge-procedure-recovery.md`: replay → recusa operacional fechada → abandono
provado → novo begin na mesma geração. Nunca relance manualmente com dispatch id novo;
exiba recusas pelo código, preservando todos os gates de autoridade, perguntas, tempo e review-fix.

**Update timeline task** — mark the current task based on outcome:
- `status: done` → `TaskUpdate({ taskId: current_task_id, status: "completed" })`
- `status: partial` or `status: blocked` → leave task as `in_progress` (shows it was interrupted)

**5.0 — Contract miss gate (Layer 0), BEFORE any status parsing.** Classify the return instead of eyeballing it for a block:

```bash
CLASSIFY=$(node "$FORGE_SCRIPTS_DIR/forge-worker-result.js" --classify --inline "$result")
SHAPE=$(printf '%s' "$CLASSIFY" | node -pe "JSON.parse(require('fs').readFileSync(0,'utf8')).shape")
```

`SHAPE == complete` → fall through unchanged. Anything else (`absent` / `status-missing` / `empty`) → run the **recovery ladder** in `shared/forge-dispatch.md § Missing worker result (contract miss)` — canonical for the ladder, the salvage bases, the repair wording and the `contract_miss` event; do not restate them here:

```bash
SALVAGE=$(node "$FORGE_SCRIPTS_DIR/forge-worker-result.js" --salvage \
  --unit "execute-task/{T##}" --plan "$PLAN_PATH" \
  --summary "$WORKING_DIR/.gsd/milestones/{M###}/slices/{S##}/tasks/{T##}/{T##}-SUMMARY.md" \
  --events "$WORKING_DIR/.gsd/milestones/{M###}/{M###}-events.jsonl" \
  --events "$WORKING_DIR/.gsd/forge/events.jsonl" \
  --code-dir "$CODE_DIR" --since "$START_SHA" --vcs "${DISPATCH_VCS:-unknown}")
```

A rung that yields a status hands back a `recovered.block` — parse **that** with the rows below. `/forge-next` is always `MODE = interactive`, so when the ladder reaches rung 4 (`blocked`), show the operator the salvage census verbatim before surfacing: what was probed and what each probe found is the actionable part, not the verdict alone.

Before a returned `partial` or `blocked` result stops this unit, settle its
CURRENT controller begin through the embedded long-workflow adapter's `complete`
command with the actual result, original snapshot and live attempt/process/root
inspection callbacks. Require the durable paused boundary and zero current lease;
preserve the original request, receipt, questions and returned snapshot in the
continuation. A status string, an inactive run or lease expiry proves no stopped
writer. Missing evidence is a named refusal; preserve the begin/claim and report
that limit rather than editing STATE or lease files to imitate a pause.
Resume a paused dispatch or a settled partial attempt with
`resume_intent:'execute'` from its durable boundary. The controller returns the
same unit for dispatch and preserves its reserved step. Use a response only at
a boundary created for a question. If the old loop snapshot is missing, use the canonical durable
locator and live callbacks described in `docs/lifecycle-resume.md`; JSON CLI flags
cannot supply these callbacks or assume ownership. Known same-owner inactive runs
with a retained claim use the proved partial-boundary branch of `resumeOwner`;
legacy unknown ownership and unreconciled writers still refuse.

When the resumed decision supplies `controller_result.details.resumed_publication`,
pass that exact object as `resumedPublication` in the normal Sidecar request or
the supervised Native options. Pass the snapshot's `workflow_id` as `workflowId`
and a fresh `dispatchId` in the Sidecar request or Native `telemetryIdentity`.
For Native, keep the existing `scope`, `contextRoot`, `milestoneId`, unit identity
and `milestoneTimeContext` bound to the resumed unit. For a resumed `plan-slice`,
pass the exact milestone plan artifact `request` described in `shared/forge-dispatch.md`.
Wait for owner publication of the returned slice and task plans before completion.
One publisher owns the
selected BEGIN. Resume the exact attempt or reconcile it through the controller
before opening another. Complete through the normal controller after publication.

When the operator explicitly chooses decomposition for a settled single-task attempt, use the administrative decompose path below. For a blocked or partial result, first require its canonical ready receipt, stop and join all possible writers, reconcile the physical roots, and preserve pending decisions. Use the real decompose-pause and owner mutation gates to validate the original attempt before running the planner.

Parse the `---GSD-WORKER-RESULT---` block:
- `status: done` → proceed to post-unit housekeeping
- `status: partial` → write `continue.md`, update STATE, emit compact signal, stop
- `status: blocked` → classify failure before surfacing to user:

| Class | Signals | Message to user |
|-------|---------|-----------------|
| `context_overflow` | "context limit", "too long", "token" | "Task too large for one context window. Run `/forge-next` again — it will retry with a more capable model." **Climbs the separate tier ladder (`standard → heavy → max`), does NOT consume `chain[]`** — but S02 re-resolves THROUGH routing at the escalated tier so a domain-specific `routing.<domain>.<phase>.<escalated-tier>` cell is honored: `ROUTE_JSON=$(node "$FORGE_SCRIPTS_DIR/forge-routing.js" --unit-type "$unit_type" --tier "$ESCALATED_TIER" --domain "$DOMAIN" --frontmatter-tier "$PLAN_TIER" --frontmatter-worker "$PLAN_WORKER" --cwd "$WORKING_DIR")` then `MODEL_ID=chain[0].id`. Escalated tier `max` is terminal → `blocked → human`. Persist the cursor `{model, engine, ts}` (engine from `chain[0].engine`) so the next `/forge-next` resumes at the escalated model. |
| `scope_exceeded` | "out of scope", "too broad" | "Task scope too broad. Ask the planner to split T## before continuing." |
| `model_refusal` | "cannot", "I'm not able", "policy" | Walk the **cross-engine chain** via routing: `NEXT=$(node "$FORGE_SCRIPTS_DIR/forge-routing.js" --unit-type "$unit_type" --tier "$TIER" --domain "$DOMAIN" --frontmatter-tier "$PLAN_TIER" --frontmatter-worker "$PLAN_WORKER" --cwd "$WORKING_DIR" --next-after "$MODEL_ID")` — this replaces the old `forge-tier-chain.js --next-after` (SAME Layer 2, new resolver — never a 4th layer). It walks the resolved chain → category fallback → `''`. **Persist the cross-engine cursor:** if `$NEXT` is non-empty, re-derive its engine (`NEXT_FAMILY=$(node "$FORGE_SCRIPTS_DIR/forge-model-alias.js" --family "$NEXT")`; `gpt→codex`, else `claude`) and write `$WORKING_DIR/.gsd/forge/tier-cursor-${RUN_ID:-legacy}-${unit_type}-${unit_id}.json` as `{"model":"$NEXT","engine":"$NEXT_ENGINE","ts":"<ISO8601 now>"}` (`mkdir -p` first) — Step 4b above preserves it until the *next* `/forge-next` receives an allowed resolver verdict, then dispatches that member by the resolved `$WORKER_MODE`. If the `$NEXT` member is codex, the verified reset (BLOCKER invariant #2 — `forge-surgical-reset.js --reset` must exit 0) runs before that next attempt captures its snapshot via `--state-init`. `forge-next` does not auto-recover mid-unit (step mode surfaces) — surface: "Model refused the task. Run `/forge-next` again — it will retry with the next model in the chain (`$NEXT`)." If `$NEXT` is empty (chain + category fallback exhausted) → do NOT write a cursor; surface "Model refused the task and the chain is exhausted. Adjust the task plan or routing config." |
| `429` | "rate limit", "429", "quota" | Same cross-engine chain-walk + cross-engine cursor-persist semantics as `model_refusal` — surface: "Rate limited. Run `/forge-next` again — it will retry with the next model in the chain (`$NEXT`)." or "chain exhausted" message if `$NEXT` empty (no cursor written). This is a `status: blocked` classification (Layer 2), distinct from a transient 429 raised as an `Agent()` exception (Retry Handler, Layer 1). |
| `400` | "400", "bad request", "invalid" | Same cross-engine chain-walk + cross-engine cursor-persist semantics as `model_refusal`. |
| `tooling_failure` | "command not found", "permission denied", "ENOENT" | "Tooling error — check that required tools are installed." |
| `external_dependency` | "API", "network", "not running" | "External dependency unavailable — resolve it and re-run `/forge-next`." |
| `unknown` | anything else | Surface raw blocker message. |

**Item capture on terminal stops.** Fires only for the branches above that do NOT persist a retry cursor — `scope_exceeded`, `tooling_failure`, `external_dependency`, `unknown`, and the chain-exhausted / tier-max-terminal sub-branches of `context_overflow`, `model_refusal`, `429`, `400` (i.e. exactly where the table says "blocked → human" / "chain exhausted" / no cursor written). It never fires when `$NEXT`/the escalated tier is non-empty and a cursor is written — the system has not given up yet.

  <!-- item-capture:blocked:start -->
  Create a work-item so the blocker is not lost, per `shared/forge-review.md § Item capture`. Dedup guard first — skip creation if an open item already exists for this source:
  ```bash
  EXISTING=$(node "$FORGE_SCRIPTS_DIR/forge-items.js" --list --json --cwd "$WORKING_DIR" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{const items=JSON.parse(s);const found=(items.items||items||[]).some(i=>i.source==='blocked/{unit_type}/{unit_id}'&&!['done','dropped'].includes(i.status));process.stdout.write(found?'1':'')}catch(e){process.stdout.write('')}})")
  if [ -z "$EXISTING" ]; then
    PAYLOAD=$(node -e "process.stdout.write(JSON.stringify({title: process.argv[1], origin: 'auto', status: 'triaged', source: process.argv[2], milestone: process.argv[3], body: process.argv[4]}))" \
      "[{classe}] {unit_type}/{unit_id} bloqueado — {resumo}" "blocked/{unit_type}/{unit_id}" "${RUN_ID:-{M###}}" "{blocker excerpt}. Recuperações tentadas: {recovery attempts, if any}")
    printf '%s' "$PAYLOAD" | node "$FORGE_SCRIPTS_DIR/forge-items.js" --add --cwd "$WORKING_DIR" || echo "WARN: item capture failed for blocked/{unit_type}/{unit_id} — continuing"
  fi
  ```
  This is a plain Bash call — never behind `AskUserQuestion`, never pauses the loop (AUTONOMY RULE intact). A non-zero `--add` exit is a warning, not a blocker for this stop path.
  <!-- item-capture:blocked:end -->

**Node Repair gate (Layer 3 — disjoint from Layers 1 and 2):** Applies ONLY when `unit_type == execute-task`. Trigger: `status: done` AND `S##-VERIFICATION.md` rows show must_have drift (artifacts `substantive:false` / `wired:false`, test-quality flags) OR `status: partial` with must_haves unmet. `Agent()` throws → Layer 1. Automatic handling of `status: blocked` → Layer 2. An explicit operator choice uses the administrative decompose path after the settled-attempt gates. Do NOT overlap. See full spec: `shared/forge-dispatch.md § Node Repair`.

1. **Read prefs** via the canonical engine CLI (single-knob convenience form — reads the jsonc catalog per layer; legacy Markdown without jsonc hard-stops — see `shared/forge-prefs-cutover.md`; NEVER a 3-file cascade node -e merge, MEM001 M005; default `2` on absence/parse error):
   ```bash
   REPAIR_BUDGET=$(node "$FORGE_SCRIPTS_DIR/forge-prefs.js" --resolved --key repair.budget --cwd "$WORKING_DIR" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{const v=JSON.parse(d).value;process.stdout.write(Number.isInteger(v)&&v>=0?String(v):'2')}catch(e){process.stdout.write('2')}})")
   ```

2. **Context-monitor suppression (S03 bridge):** read `$(node -e "require('os').tmpdir()")/forge-ctx-${SESSION_ID}.json`; if absent/unreadable → treat as non-CRITICAL. If `severity == "CRITICAL"` → suppress DECOMPOSE and PRUNE (force RETRY or blocked).

3. **Budget check (via helper — review S04 R9; NUNCA improvisar edit de YAML):**
   ```bash
   PLAN="$WORKING_DIR/.gsd/milestones/{M###}/slices/{S##}/tasks/{T##}/{T##}-PLAN.md"
   REPAIR_COUNT=$(node "$FORGE_SCRIPTS_DIR/forge-repair.js" --read-budget "$PLAN" | node -e "process.stdout.write(String(JSON.parse(require('fs').readFileSync('/dev/stdin','utf8')).repair_count))")
   if [ "$REPAIR_COUNT" -ge "$REPAIR_BUDGET" ]; then
     : # budget exhausted → fall through to blocked → human
   else
     # incrementa ANTES do dispatch (persiste em disco — sobrevive compaction); throw se frontmatter ausente
     REPAIR_COUNT_NEW=$(node "$FORGE_SCRIPTS_DIR/forge-repair.js" --increment-budget "$PLAN" | node -e "process.stdout.write(String(JSON.parse(require('fs').readFileSync('/dev/stdin','utf8')).repair_count))")
   fi
   ```

4. **Classify:**
   ```bash
   # is_large_task: derivado deterministicamente do plano (review S04 R6)
   IS_LARGE=$(node "$FORGE_SCRIPTS_DIR/forge-repair.js" --is-large-task "$PLAN" | node -e "process.stdout.write(String(JSON.parse(require('fs').readFileSync('/dev/stdin','utf8')).is_large_task))")
   REPAIR_JSON=$(node "$FORGE_SCRIPTS_DIR/forge-repair.js" --classify '<json-input>')
   # Input: {failure_shape, severity, worker_explained, signals} from result block + S##-VERIFICATION.md + S##-SYMBOL-CHECK.md
   # signals.is_large_task = $IS_LARGE (frontmatter large_task vence; senão heurística >5 steps | >=3 artifacts | >250 linhas)
   # --cwd $CODE_DIR when under isolation (avoids false MISSING in worktree)
   ```
   Capture `{strategy, reason}` from output.

5. **Dispatch strategy** (per `shared/forge-dispatch.md § Node Repair`):
   - `retry` → re-dispatch same `forge-executor` with `## Verification Failures` + `## Repair Hint` (reason) injected.
   - `decompose` → idempotency guard: if `T##.1-PLAN.md` exists → skip dispatch. Otherwise:
     > Antes de despachar o forge-planner em decompose mode, exiba o **Spawn Liveness Banner** (ver `shared/forge-dispatch.md § Spawn Liveness Banner`) — duração estimada `plan-slice`: ~2–4 min.
     ```
     Agent({ subagent_type: 'forge-planner', prompt: <plan-slice template>
       + "\n\nMODE: decompose\nTARGET_TASK: {T##}\n\n## Unmet Must-Haves\n{diff list}\n\n## Why it failed\n{result/SUMMARY excerpt}" })
     ```
     After return, re-derive next unit (sub-tasks `T##.1`, `T##.2` … now visible via `forge-parallelism.js`).
     Safe single-task repair continuation (issue343 R9): before any owner mutation, stop/join the original worker and every possible descendant, keep its original request and receipt, and reconcile all physical roots using the host's actual attempt adapters. Call the real host API `forge-long-workflow-adapter.invoke(hostRuntime, loopMode, 'decompose-pause', currentOwnerInput, snapshot, liveAttemptOptions).result` and persist ONLY its returned snapshot. `liveAttemptOptions` supplies the original begin-bound `inspectAttempt`, actual `processProbe` and per-root `reconcileRoots` callbacks already used by the controller. It must observe the canonical ready receipt with a settled result of done, partial or blocked. Bind the original plan to the recorded execution input hash or to the validated milestone sidecar seal for the exact request and physical code contract. Only the canonical repair_count increment may differ from those original plan bytes. Unknown legacy hashes and changed original goals remain refused. This administrative pause records cancelled repair intent, releases that exact begin/lease and leaves the parent unchecked; it never accepts the parent's delivery. The workflow and current step count are retained. A missing/foreign attempt, unreconciled root or pending decision refuses before mutation.

     Owner mutation gate around this dispatch (issue 343, mandatory): after the idempotency guard and before the banner and planner above, choose the 2–4 sub-task IDs (`{T##}.1`, `{T##}.2`, …), open the owner intent and add the line `ANNOUNCED_SUBTASKS: {T##}.1,{T##}.2` to that planner prompt; after the planner returns and before re-deriving the next unit, admit exactly those bytes:
     ```bash
     MUTATION_JSON=$(node "$FORGE_SCRIPTS_DIR/forge-plan-validation.js" begin-mutation --operation decompose \
       --milestone "{M###}" --slice "{S##}" --parent "{T##}" --task "{T##}.1" --task "{T##}.2" \
       --owner "$WORKING_DIR" --cwd "$WORKING_DIR") || stop
     MUTATION_REF=$(node -pe 'JSON.parse(process.argv[1]).mutation.mutation_ref' "$MUTATION_JSON")
     node "$FORGE_SCRIPTS_DIR/forge-plan-validation.js" finish-mutation --ref "$MUTATION_REF" --cwd "$WORKING_DIR" || stop
     ```
     `begin-mutation` runs only at the owner safe boundary (`plan-mutation-boundary-deferred` while a begin, lease or transaction is open) and the same request replays its open intent. `finish-mutation` admits the sub-tasks strictly (new announced IDs, explicit `depends`/`writes`, parent bytes unchanged except the `DECOMPOSED` line, no unknown reference or cycle) or refuses by name, writing nothing and keeping the intent and candidate bytes for correction. Until the admission exists the slice stays unready across restart: never re-derive or dispatch a sub-task over an open or refused intent, and never edit the mutation chain by hand. This gate adds no cohort: `forge-next` still dispatches exactly one unit. After the strict admission, call `invoke(hostRuntime, loopMode, 'decompose-continue', { ...currentOwnerInput, mutation_ref: mutationRef }, pausedSnapshot, liveAttemptOptions).result` through the same real host API. Re-attest the original stopped attempt and reconciled roots; keep its receipt and parent begin unchanged. Persist the returned snapshot and follow only its canonical child dispatch. It binds the fresh child begin to this exact pause and mutation, reuses only the cancelled parent's existing bound step reservation for the canonical first child and creates no run/cohort. The idempotency guard suppresses duplicate planning only: existing child files still require the canonical intent/ref and actual admission. Never clear current_unit, reset counters or mark the parent done manually. After children, dependent work and slice closure refuse with `decomposition-verification-required` until all child completions and the original parent's contract have genuine aggregate verification; independent work remains selectable. Once every child has a genuine scoped completion and historical delivery, the next canonical selection automatically returns a fresh REAL execute-task of the original parent, with controller_result.decomposition_verification binding the exact mutation, pause and child proofs. Follow that single dispatch through the existing resolver/worker/gates and normal completion; append the instruction to verify the original parent contract against the integrated child work, reuse completed evidence when applicable, and never regenerate the graph or manufacture a done result. It uses a new begin/key and the normal model policy, not the cancelled parent receipt. Only that fresh verified parent completion satisfies parent-dependent work and slice closure. A failure retains the normal retry/partial/question flow. Further children and this real parent verification charge normal steps and stop at the existing budget; default forge-next still delivers one substituted child before stopping.
   - `prune` → **`AskUserQuestion`** (interactive — forge-next is always interactive):
     ```
     AskUserQuestion({
       question: "O worker declarou o requisito '{requirement}' impossível de implementar. O que fazer?",
       options: ["Podar e continuar", "Tentar novamente (retry)", "Bloquear para revisão humana"]
     })
     ```
     If "Podar e continuar": write entry to `{WORKING_DIR}/.gsd/milestones/{M###}/slices/{S##}/{S##}-CONTEXT.md § Decisions` naming pruned requirement + rationale + task ID.
     If "Tentar novamente": override strategy to `retry`, re-classify accordingly.
     If "Bloquear": fall through to `blocked → human`.
   - `blocked` → fall through to existing `blocked → human` path.

6. **Append repair event:**
   ```bash
   echo "{\"ts\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"event\":\"repair\",\"unit\":\"execute-task/{T##}\",\"milestone\":\"{M###}\",\"slice\":\"{S##}\",\"task\":\"{T##}\",\"strategy\":\"$REPAIR_STRATEGY\",\"repair_count\":$REPAIR_COUNT_NEW,\"reason\":\"$REPAIR_REASON\"}" >> "$WORKING_DIR/.gsd/milestones/{M###}/{M###}-events.jsonl"
   ```

### 6. Post-unit housekeeping

> **BATCH RULE (2026-08-24, turn consolidation):** compose every input FIRST, then execute
> the SHELL of the sub-steps below in **as few Bash invocations as possible — target ONE
> combined fence**. The fences define WHAT runs and in what order, not how many tool calls
> you spend. `Agent()` dispatches and conditional prose branches stay outside.

**a) Append to per-milestone event log** — append one line to `{WORKING_DIR}/.gsd/milestones/{M###}/{M###}-events.jsonl` (M004+; create dir if missing):
```json
{"ts":"{ISO8601}","unit":"{unit_type}/{unit_id}","agent":"{agent_name}","milestone":"{M###}","status":"{done|blocked|partial}","summary":"{one-liner}"}
```
Each entry must be a single line. Append-only is atomic up to PIPE_BUF — event lines are <512B → safe without lockfile. Legacy fallback: `.gsd/forge/events.jsonl` if `{M###}` not resolved.

**b) Update per-milestone STATE** — advance to next unit position via `scripts/forge-state.js --update {M###} --json '{...}'`. Dashboard regen happens separately via `scripts/forge-dashboard.js`.

**c) Append decisions** — if `key_decisions` in result, write to the fragment store via `forge-decisions.js --write` (stdin JSON):

<!-- pre-S03: this used to Edit/cat >> {M###}-DECISIONS.md or .gsd/DECISIONS.md directly -->

Partition rule:
- Milestone-bound task (T## inside a slice, `{M###}` is set) → `unit_id = {M###}`
- Loose `/forge-task` run (no milestone, `{task-id}` is set) → `unit_id = {task-id}`

```bash
FORGE_SCRIPTS_DIR=$([ -f scripts/forge-decisions.js ] && echo scripts || echo "${FORGE_HOME:-$HOME/.forge-agent}/scripts")
DECISIONS_UNIT_ID="${M###:-${task_id:-}}"
if [ -n "$DECISIONS_UNIT_ID" ]; then
  printf '%s' "$key_decisions_json" | node "$FORGE_SCRIPTS_DIR/forge-decisions.js" --write --cwd "$WORKING_DIR"
else
  echo "[forge-next] WARNING: no unit_id for decisions — skipping fragment write" >&2
fi
```

Where `key_decisions_json` is a JSON object `{ "unit_id": "$DECISIONS_UNIT_ID", "decisions": [...] }` built from the `key_decisions` field of the worker result. The global `.gsd/DECISIONS.md` is rebuilt from fragments during `complete-milestone` (forge-merger, S05). Do NOT write directly to `.gsd/DECISIONS.md` or any `M###-DECISIONS.md` file.

**d) Memory extraction** — use the zero-model policy before any resolver or provider work (blocking when selected):

```bash
MEMORY_POLICY=$(printf '%s' "$RESULT_BLOCK" | node "$FORGE_SCRIPTS_DIR/forge-cost-policy.js" memory \
  --unit-type "$unit_type" --cwd "$WORKING_DIR" --stdin 2>/dev/null) || MEMORY_POLICY='{"decision":"extract","reason":"policy-error"}'
```

Append a `memory-policy` event for every decision. If `MEMORY_POLICY.decision != "extract"`, skip resolver and agent and continue to d-reinject. The fallback is deliberately fail-open (`extract`) when the policy cannot run.

Determine which summary file was just written:
- `execute-task` → `.gsd/milestones/{M###}/slices/{S##}/tasks/{T##}-SUMMARY.md`
- `plan-slice` → `.gsd/milestones/{M###}/slices/{S##}/{S##}-PLAN.md`
- `complete-slice` → `.gsd/milestones/{M###}/slices/{S##}/{S##}-SUMMARY.md`
- `estimate-milestone` → `.gsd/milestones/{M###}/{M###}-OPTIONS.json`
- `plan-milestone` → `.gsd/milestones/{M###}/{M###}-ROADMAP.md`
- `complete-milestone` → `.gsd/milestones/{M###}/{M###}-SUMMARY.md`
- other → use the result block only

Resolve `memory-extract` with the canonical resolver and prepare this input for the output-only `forge-memory` agent:
```
WORKING_DIR: {WORKING_DIR}
UNIT_TYPE: {unit_type}
UNIT_ID: {unit_id}
MILESTONE_ID: {M###}

SUMMARY_CONTENT:
{full content of the summary/plan file read above, or "(none)" if not found}

RESULT_BLOCK:
{full ---GSD-WORKER-RESULT--- block verbatim}

KEY_DECISIONS:
{key_decisions field from result, or "(none)"}

EXISTING_MEMORY:
{owner-read current fragment/projection for this unit, or empty facts/stats}
```

Use `buildNativeInvocation` plus the active native tool capabilities for a
native route, including the fresh Claude binding required by the common native
contract; invoke its structured arguments unchanged. Use
`forge-unit-sidecar --request` for a declared sidecar route. Native results go
through an external JSON request to
`forge-unit-sidecar --accept-native-memory`; include the exact
`native.telemetry` object as `invocationTelemetry` in that request. Both routes
validate, persist a
ready receipt, and call the same owner publisher. Set `publicationSafe:true`
only with `ownerJoined`, `checkedAt`, and every protected snapshot listed as
ended. Para milestone, a extração nativa passa pelo precheck e pela invocação
supervisionada com `milestoneTimeContext` da unidade de origem (§ Tempo da milestone).

Native refusal and provider failure use that same acceptance command. Build the
external request from owner-known `cwd`, `contextRoot`, `sourceUnitType`,
`sourceUnitId`, optional `milestoneId`, `workflowId`, `dispatchId`,
`extractionId`, `sourceFingerprint`, `route`, `hostRuntime`, `resultFile`,
`publicationSafe`, and `publicationBoundary`. If `buildNativeInvocation` returns
`ok:false`, do not call the provider; omit `rawResult` and set
`nativeFailure:{reason_code:native.reason_code,provider_called:false,telemetry:native.telemetry||null}`.
If the native provider throws or `invokeNative` returns `ok:false` after calling
it, use the same request with `provider_called:true` and the adapter telemetry.
Write no hint or provider diagnostic into the request. In both cases run
`node "$FORGE_SCRIPTS_DIR/forge-unit-sidecar.js" --accept-native-memory <request-file>`
and use its JSON result as the durable failure outcome. This acceptance remains
nonblocking for the completed source unit. A policy `skip` never enters this
failure path because it performs no resolver, adapter, or provider work.

Unsupported model/effort, missing
auth, invalid/partial/blocked output, quarantine or publication failure warns
and does not block the completed source unit. Report saved memory only from the
publication outcome, never from provider success.

<!-- forge:dispatch:end -->

**d-reinject) Must-haves re-injection diff (scope_reduction)** — runs after memory extraction, before isolation cleanup. Applies to `execute-task` units only.

Read `scope_reduction.reinject` from prefs (canonical engine CLI, pattern identical to `plan_check.mode`; default `auto`). If `off` → skip this step (PRUNE still registers in CONTEXT — independently of this pref).

```bash
REINJECT_RESULT=$(node "$FORGE_SCRIPTS_DIR/forge-repair.js" --reinject-diff \
  --plan "$WORKING_DIR/.gsd/milestones/{M###}/slices/{S##}/tasks/{T##}/{T##}-PLAN.md" \
  --verification "$WORKING_DIR/.gsd/milestones/{M###}/slices/{S##}/{S##}-VERIFICATION.md" \
  --pruned "$PRUNED_IDS" \
  --must-haves-status "$MUST_HAVES_STATUS_JSON" 2>/dev/null || echo '{"dropped":[],"capped":false}')
```

Where `PRUNED_IDS` = comma-separated IDs from any PRUNE decisions made in this unit's repair routing (empty if none); `MUST_HAVES_STATUS_JSON` = `must_haves_status` field from the worker result (if present).

If `dropped.length > 0`: when building the next unit's worker prompt (Step 3), append:

```markdown
## Requisitos pendentes re-injetados

Os seguintes requisitos planejados não foram entregues pela unidade anterior e permanecem em aberto:
{bullet list of dropped items}
{if capped: "⚠ Lista truncada em 10 itens — ver S##-VERIFICATION.md para lista completa."}
```

Also append this same section to `{WORKING_DIR}/.gsd/milestones/{M###}/slices/{S##}/{S##}-SUMMARY.md`.

**d-release) Ask for the claim release (unit boundary)** — runs after the re-injection diff, before
isolation cleanup. Applies to units that went through the claim gate (`execute-task`, `review-fix`);
skip otherwise.

Run the **canonical release invocation** of `shared/forge-claim-gate.md § Release lifecycle`
verbatim, with `RUN_ID`, `WORKING_DIR` and (per the B2 rule stated there) `CODE_DIR` bound to this
dispatch's values. Mechanisms, probes, TTL rule and flag set live in that section — do not restate
them here, and do not add flags it does not list.

**Fail-soft, by decision.** Asking for a release is *measuring*; a measurement that cannot be taken
leaves the claim standing, which is the safe side. A non-zero exit, invalid JSON or a refused
request (`held: true`) echoes one line and the flow **continues** — the deliberate opposite of the
pre-dispatch gate, which is enforcing. The `claim-release` event is written **by the module**
(`shared/forge-dispatch.md § Event claim-release`), never narrated here.

<!-- forge:linked-task:cleanup-order:start -->
Milestone com contrato e task ligada (§ Tempo da milestone, trecho Task ligada e endpoint): a limpeza de isolamento abaixo só roda depois de ACK real de `complete-milestone` → endpoint `--verify` → `--record` → `--handoff` → início da task por `/forge-task --resume {T}` (lifecycle `started`), ou depois do encerramento explícito da cadeia. Com a cadeia bloqueada ou aguardando início explícito, não rode a limpeza abaixo: ela fica adiada com o motivo nomeado na linha de progresso (`Limpeza de isolamento de {M} adiada: {cadeia bloqueada: código | aguardando início explícito da task ligada {T}}.`) e volta a ser elegível no início real ou no encerramento explícito da cadeia. A política (`worktree_cleanup_on_complete`, `milestone_cleanup`) não muda. Milestone sem task ligada segue exatamente como abaixo.

<!-- forge:linked-task:cleanup-order:end -->
**e) Isolation cleanup (complete-milestone only)** — if the unit just processed was `complete-milestone` with `status: done`, release the isolation. No-op when `ISOLATION_MODE == shared`; `branch` mode checks the repo back out to the default branch (the `forge/{run}` branch is kept for PR/merge); `worktree` mode removes the worktree only if `worktree_cleanup_on_complete: true` in prefs. Never run this on partial/blocked — the branch/worktree must survive for resume:
```bash
node "$FORGE_SCRIPTS_DIR/forge-isolation.js" --cleanup --run "$ISO_RUN" --cwd "$WORKING_DIR" || true
```

**f) Emit progress + next action** — no máximo três linhas:
```
✓ {T##} — {resultado em uma frase} · executor {nativo|sidecar} {engine} ({modelo resolvido ou enviado})
Validação: {n de m critérios verificados no {T##}-DELIVERY.json}{; pendências: IDs}
→ Próximo passo: /forge-next ({próxima unidade}){ · decisão pendente: {ID} — {pergunta curta}}
```

`{T##}` é o ID da unidade processada. O executor e o modelo vêm da rota deste despacho (resolvido no nativo, enviado no sidecar); o que faltar fica `desconhecido`. A validação conta os critérios do DELIVERY da unidade; sem DELIVERY, diga `Validação: sem DELIVERY para esta unidade`. Read the next unit from the per-run `M###-STATE.md` you just updated, not the root dashboard. Mostre a decisão pendente somente quando houver; não acrescente outro resumo além dessas linhas.

Exception — when the unit just processed was `complete-milestone` with `status: done`, add ONE line naming the deliverable:
```
Entregável: branch `forge/{run}` — pronta para push e PR. Pronta para PR — a integração na branch default é do operador; o loop nunca integra.
```

---

## Worker Prompt Templates

**Read `$FORGE_SHARED_DIR/forge-dispatch.md`** and use the worker prompt template for the current `unit_type`. Substitute all placeholders with actual values from the loaded context.

---

## Continue-Here Protocol

If a worker returns `status: partial`:

1. Write `.gsd/milestones/M###/slices/S##/continue.md`:
```markdown
---
milestone: M###
slice: S##
task: T##
step: {completed_step}
total_steps: {total}
saved_at: {ISO8601}
---

## Completed Work
{from worker result}

## Remaining Work
{from worker result}

## Decisions Made
{from worker result}

## Next Action
{specific next step to resume from}
```

2. Write the per-run state `.gsd/milestones/M###/M###-STATE.md` (via `scripts/forge-state.js` — never the root `.gsd/STATE.md`, which is a generated dashboard) to point to this task with `phase: resume`, then run `node scripts/forge-dashboard.js --cwd .` to regenerate the dashboard.
3. Tell the user: `Trabalho parcial salvo em continue.md: {o que ficou feito}. Continua executável: {o que segue}. Decisão pendente: {ID ou nenhuma}. Para retomar: /forge-next.`

On resume: per-run STATE has `phase: resume` → read `continue.md`, inline into worker prompt with instruction "Resume from continue.md — skip completed work, start from Next Action."

**Native questions:** Before conducting questions, read `shared/forge-interaction.md` (or `${FORGE_HOME:-~/.forge-agent}/shared/forge-interaction.md` in consumer projects). Apply its host adapter to every question example below and in loaded references; required unanswered decisions remain pending. Existing auto/headless deferment policies still apply.

## Authorized continuity per unit

Before recovery, load and read the mandatory instructions:
```bash
node "$FORGE_SCRIPTS_DIR/forge-procedure-context.js" --phase recovery --cwd "$WORKING_DIR" || exit 1
```
Use `shared/forge-dispatch.md ? Authorized continuity per unit` for the actual
adapter entrypoints and runtime callbacks. The loaded recovery procedure owns the
checklist; personal and interaction contracts still own live authority and questions.
Keep the existing unit/roots/claims, receipt, historical deadline and pending IDs.
This composition alone authorizes neither host execution nor preference rewrites.
Separately authorized Forge maintenance follows `shared/forge-direct-actions.md`.


<!-- forge346-native-effort -->
When the active Claude Agent schema exposes a per-call effort parameter, report both effort_transports:['agent-argument'] (alongside any observed frontmatter transport) and reasoning_efforts with its exact observed enum. buildNativeInvocation prefers that argument and sends the resolved effort unchanged. Without this observation, retain the fingerprinted agent-frontmatter binding and its strict mismatch refusal. Do not infer capability from another session, installed version or prompt text. Before opening a new lease, preflightNativeBinding with these same observed capabilities; keep ordinary native preparation/publication and pending-decision gates.
