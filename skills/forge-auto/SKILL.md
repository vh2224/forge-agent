---
name: forge-auto
description: "Executa o milestone inteiro de forma autonoma ate concluir."
allowed-tools: Read, Write, Edit, Bash, Agent, Skill, TaskCreate, TaskUpdate, TaskList, TaskStop, SendMessage, AskUserQuestion, WebSearch, WebFetch
---

Nos despachos sidecar, siga `shared/forge-bidirectional-sidecar.md § Identidade do sidecar exibida na conversa`: anuncie a solicitação pré-disparo e repasse literalmente as linhas `[forge-agente]` do stderr; as linhas `[forge-sidecar]` ficam no registro técnico e só são repassadas nos casos daquele contrato.

Mensagens ao usuário seguem `shared/forge-communication.md` (no repositório ou em `${FORGE_HOME:-~/.forge-agent}/shared`), projetado no bloco gerenciado do CLAUDE.md e do AGENTS.md.

## Direct execution and maintenance boundary

Apply `shared/forge-direct-actions.md` to eligible direct actions and explicitly
authorized repairs of Forge itself. Stop/refusal paths below stop that dispatch;
they do not forbid the separately authorized maintenance path. Preserve original
routes/reservations, reconciled roots, claims, gates and independent review, and
record the actual executor. Neither a refusal nor standing routing recovery
permission alone authorizes host execution. Never fabricate worker delivery.

## Personal selection - before any operational load

For natural-language UAT feedback, apply `shared/forge-direct-actions.md` before
re-entering this loop. Eligible known corrections use the current code directory
and work artifacts, with verification and a personal checkpoint; do not replay
the milestone loop for the correction. Never edit concurrently with a live worker.
An explicit `/forge-auto` command retains the lifecycle below.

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
    if ! node "$FORGE_SCRIPTS_DIR/forge-milestone-time-selection.js" --enroll --source forge-auto --cwd "$WORKING_DIR" --milestone "$RUN_ID"; then
      echo "Milestone time enrollment failed for $RUN_ID; stop before selection or dispatch." >&2
      exit 1
    fi
    if ! node "$FORGE_SCRIPTS_DIR/forge-state.js" --create "$RUN_ID" --phase estimate-milestone --next-action "Estimate time options for milestone $RUN_ID" --auto-mode on --cwd "$WORKING_DIR" > /dev/null; then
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

## Provider-neutral loop authority (S07)

Read `shared/forge-lifecycle.md` before entering the unit loop. Resolve the
current host explicitly as `claude|codex`, then call
`scripts/forge-long-workflow-adapter.js` with `--mode auto`. Preserve the
returned `snapshot` across iterations/compaction; it is the loop identity.

The adapter action is authoritative: `dispatch` permits the existing body below
to execute only the selected unit; `pause` persists/yields at its boundary;
`continue` requests the next iteration; `stop` ends. The prose below may render
prompts and invoke the selected host, but it must not re-select a unit, acquire a
second lease, invent a boundary, or change host. Only an explicit `resume` with
the durable boundary may change `host_runtime`. This adapter never spawns or
implements fallback; dispatch remains the S06 boundary.

## Tempo da milestone

Contrato canônico: `shared/forge-milestone-time.md` (no repositório ou em
`$FORGE_SHARED_DIR`, instalado em `${FORGE_HOME:-~/.forge-agent}/shared`). Leia-o
antes do primeiro dispatch de uma milestone com contrato de tempo; sem contrato,
nada desta seção se aplica e o loop segue igual. Este texto não concede autoridade
nem aplica a guarda: quem decide é o código citado no contrato.

Presença: em toda chamada do adaptador de loop, inclua `time_session` no `--json`
com a sessão do host; o owner grava a presença só quando há contrato. No início da
sessão, antes do primeiro dispatch e fora de janela protegida, registre:
```bash
TIME_SESSION="${SESSION_ID:-${CLAUDE_SESSION_ID:-}}"
[ -n "$TIME_SESSION" ] && node "$FORGE_SCRIPTS_DIR/forge-milestone-time.js" --presence session-start \
  --session "$TIME_SESSION" --cwd "$WORKING_DIR" --milestone "$RUN_ID" --json
```
Ao encerrar o loop, o mesmo comando usa `session-end`. Resultado `no-contract` não é erro.

Admissão nativa: antes de toda invocação nativa de unidade de milestone (unidade
única, cada entrada do lote com `unit_type=execute-task` e `unit_id=$ENTRY_ID`,
plan-check, review-fix, extração de memória, pernas nativas de revisão, fallback e
cada re-dispatch do Retry Handler), rode o precheck com a unidade real:
```bash
TIME_UNIT="${unit_type}/${unit_id}"
node "$FORGE_SCRIPTS_DIR/forge-milestone-time-admission.js" --admit-transport \
  --cwd "$WORKING_DIR" --milestone "$RUN_ID" --unit "$TIME_UNIT" --json
TIME_ADMIT_EXIT=$?
[ "$TIME_ADMIT_EXIT" -eq 3 ] && stop
```
Saída 3 para antes de qualquer provider: mostre a mensagem de teto e siga a parada
do adaptador. O precheck só antecipa a recusa; a garantia fica no transporte. A
invocação nativa supervisionada de `scripts/forge-native-invocation.js` recebe
`milestoneTimeContext: { cwd: WORKING_DIR, milestone: RUN_ID, unit: TIME_UNIT }`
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
- Checkpoint: `Checkpoint de tempo salvo em {M}: estouro de {estouro} sobre o teto de {teto}. Decisão pendente: {time-cap-ID}: estender por emenda explícita ou encerrar como parcial. Para retomar depois da extensão: /forge-auto {RUN_ID}.`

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
   econômica do contrato de interação; o loop não segue sem resposta.
3. Grave só a resposta explícita do operador com
   `--answer --round <ID> --response "<texto exato do operador>" --source user-text|tool-answer`;
   resposta vazia, estrangeira ou conflitante não avança. Nova rodada, mesmo fluxo.
4. O próprio caller do host registra a escolha por `decideObserved`, conforme o
   exemplo executável em `shared/forge-milestone-time.md § Ponte viva dos hosts`.
   Monte o callback com a resposta real já observada no canal nativo ou na conversa;
   o operador não precisa escrever um adaptador. A CLI avulsa `--decide` continua
   recusando JSON/flags como autoridade com `time-decision-attestation-required`.
   Nunca repita essa CLI para destravar o fluxo.
5. Continue com `forge-long-workflow-adapter.js --command resume-time-option` e o mesmo snapshot do loop;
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

Após a conclusão genuína do sucessor, use o comando `resume-delivery` do mesmo
adaptador de loop, com o snapshot salvo e o `repair_begin_key` retornado por start.
Ele valida a publicação e retorna continue; só então chame next normalmente.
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

# Same resolution for the shared reference specs. The installer COPIES shared/*.md
# into ${FORGE_HOME:-$HOME/.forge-agent}/shared/, so a bare relative `shared/X.md`
# resolves only inside the forge-agent repo itself — in every consumer project it is
# a dead path. Without this, following a spec is a per-session guess.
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
  - Deactivate this run (same mechanic as the Agent()-failure halt): set auto-mode.json/runs entry
    inactive, then STOP the loop.
  - Surface to the operator: arquivo + linha + como-corrigir (from errors[]).
  - When any `errors[]` entry has `code == "legacy-md-without-jsonc"`, re-emit that entry's
    `errors[].message` VERBATIM, without paraphrasing. Use `shared/forge-prefs-cutover.md § Canonical message`
    as the message contract; STOP without retry or handoff loops (headless-safe).
  - Do NOT proceed on WORKERS_ENGINE=claude / effort defaults / any fallback value.
```
`warnings[]` (advisory schema validation, `⚠` on stderr) do NOT stop — only exit≠0 halts.

The resolved object is `{ok, prefs, errors[], warnings[], layers}`. Throughout this skill **`PREFS` = `.prefs`** from this one call. Store as: `STATE`, `PREFS` (the resolved `.prefs` object), `ALL_MEMORIES`, `CODING_STANDARDS`.

**Extract effort & thinking off the resolved `PREFS` object (defaults identical to the old inline snippet):**
- `EFFORT_MAP` ← `PREFS.effort` (per-phase effort table; default: opus/planning phases = `medium`, sonnet/haiku phases = `low`)
- `THINKING_OPUS` ← `PREFS.thinking.opus_phases` (default: `adaptive`)

**CODING_STANDARDS section extraction** — to minimize token usage, extract these named sections from the file for selective injection:
- `CS_LINT` — content of `## Lint & Format Commands` section only
- `CS_STRUCTURE` — content of `## Directory Conventions` + `## Asset Map` + `## Pattern Catalog` sections
- `CS_RULES` — content of `## Code Rules` section only
If CODING-STANDARDS.md is missing, all section variables are `"(none)"`.

**Extract notifications pref off the resolved `PREFS` object:**
- `NOTIFICATIONS_ON` ← `PREFS.notifications`; if absent or not `on`/`off`, default `on`. Store as `NOTIFICATIONS_ON`.

Initialize:
```
session_units    = 0
COMPACT_AFTER    = PREFS.compact_after if set and not "unlimited", else "unlimited"
                   (0 or "unlimited" disables context checkpoints entirely — this is the default)
completed_units  = []
PUSH_AVAILABLE   = null   # sentinel: not yet probed this session
```

**Probe PushNotification (1x per session, cached):**
Run `ToolSearch("select:PushNotification")` exactly once. If the result contains an entry for `PushNotification`, set `PUSH_AVAILABLE = true`; otherwise `PUSH_AVAILABLE = false`. Never re-probe — use the cached value for all subsequent call-sites. PushNotification is a deferred tool; `ToolSearch` is the correct detection method (not tool-list introspection).

**Push helper (define-once, use-thrice):**
To fire a notification at any of the 3 call-sites: if `NOTIFICATIONS_ON != "on"` OR `PUSH_AVAILABLE != true` → silent-skip (no error, no log). Otherwise call:
```
PushNotification({ title: "Forge — {RUN_ID}", message: <mensagem pt-BR> })
```
Use this helper at every call-site below. Never duplicate the guard logic.

**Cleanup orphaned tasks** — call `TaskList`. If any tasks have `status: in_progress` (leftover from a previous crashed session), mark them completed to keep the UI clean:
```
TaskUpdate({ taskId: <id>, status: "completed" })
```
Do this for ALL in_progress tasks before starting the loop. Skip if TaskList returns empty.

**Auto-resume:** only the selected bound RUN_ID may be read or updated.
A stale heartbeat describes process activity, not completion. Never sweep registry
entries or use auto-mode.json to select/deactivate work. Compact recovery reloads
the personal snapshot and the selected per-run state, preserving continue.md.

## Orchestrate — AUTO MODE

### Multi-run activation (M004+)

Resolve which run this invocation operates on, based on `$ARGUMENTS` and the active-run registry. This block runs BEFORE the legacy single-run activation below.

Use RESOLVE/STATUS/RUN_ID/RUN_KIND from the personal selection guard above.
Do not re-resolve from cwd or a shared marker after selecting the owning project.


**Isolation setup (branch/worktree)** — when `$STATUS` resolves to `activate-new` or `resume`, apply `forge_isolation` from prefs BEFORE the per-status registry actions below. For `refuse`/`error`, skip entirely — never touch git on a refused invocation. The script is idempotent (re-running on resume is a no-op: `already-on-branch` / `already-exists`). In legacy mode (`RUN_ID` empty), substitute `$ISO_RUN` with the active milestone ID from STATE.md.

```bash
ISO_RUN="$RUN_ID"
ISO_RESULT=$(node "$FORGE_SCRIPTS_DIR/forge-isolation.js" --setup --run "$ISO_RUN" --cwd "$WORKING_DIR")
ISOLATION_MODE=$(node -e "process.stdout.write((JSON.parse(process.argv[1]).mode)||'shared')" "$ISO_RESULT")
WORKTREE_DIR=$(node -e "const r=JSON.parse(process.argv[1]);const w=(r.repos||[]).find(x=>x.worktree&&x.status!=='error');process.stdout.write(w?w.worktree:'')" "$ISO_RESULT")
# RUN_BRANCH — the branch this run OWNS, read back from what the setup actually
# did, never re-derived by concatenating `forge/` with the run id. Re-deriving a
# naming convention is the exact defect S04 removed from `deriveWorktreePath`:
# the moment `branch_pattern` differs from the default, or a repo failed and was
# never checked out, a derived string names a branch that does not exist.
# Reachable cases, all three real:
#   branch/worktree mode, ≥1 repo ok → that repo's `branch` (all repos of a run
#                                      share one branch name — `resolveBranchName`
#                                      is called once per setup)
#   shared mode                      → `repos: []` by construction (setupForRun
#                                      returns early) → empty → recorded as null
#   every repo errored               → no `status!=='error'` row → empty → null,
#                                      and the ISO_ERRORS rule below already stops
RUN_BRANCH=$(node -e "const r=JSON.parse(process.argv[1]);const b=(r.repos||[]).find(x=>x.branch&&x.status!=='error');process.stdout.write((b&&b.branch)||r.branch||'')" "$ISO_RESULT")
ISO_ERRORS=$(node -e "const r=JSON.parse(process.argv[1]);process.stdout.write((r.repos||[]).filter(x=>x.status==='error').map(x=>x.path+': '+x.error).join('; '))" "$ISO_RESULT")
ELEVATED=$(node -e "process.stdout.write(String(JSON.parse(process.argv[1]).elevated||false))" "$ISO_RESULT")
ELEV_REASON=$(node -e "process.stdout.write(JSON.parse(process.argv[1]).elevation_reason||'')" "$ISO_RESULT")
WORKTREES_JSON=$(node -e "const r=JSON.parse(process.argv[1]);process.stdout.write(JSON.stringify((r.repos||[]).filter(x=>x.worktree&&x.status!=='error').map(x=>({repo:x.path,path:x.worktree}))))" "$ISO_RESULT")
echo "ISOLATION_MODE=$ISOLATION_MODE"
echo "WORKTREE_DIR=${WORKTREE_DIR:-—}"
echo "ISO_ERRORS=${ISO_ERRORS:-none}"
[ "$ELEVATED" = "true" ] && echo "⚠ require_worktree: elevado a worktree ($ELEV_REASON) → CODE_DIR=${WORKTREE_DIR:-?}"
```

Isolation rules (CRITICAL — the operator configured this; honor it):
- `ISOLATION_MODE == shared` → `WORKER_CWD = $WORKING_DIR`. Nothing else to do.
- `ISOLATION_MODE == branch` → `WORKER_CWD = $WORKING_DIR`. Workers commit on the `forge/{run}` branch the setup just checked out.
- `ISOLATION_MODE == worktree` → `WORKER_CWD = $WORKTREE_DIR` (bootstrap value). In a multi-repo workspace, once `$PLAN_PATH` exists the resolver selects the explicit primary repo and emits the complete `repo_roots`/`writable_roots` scope. A fully attributed cross-repo plan is supported; an ambiguous or incomplete plan is refused. `.gsd/**` artifacts ALWAYS stay under `$WORKING_DIR`.
- If `ISO_ERRORS` is non-empty AND every repo failed (`WORKTREE_DIR` empty in worktree mode, or no repo succeeded in branch mode) → STOP. Surface the errors to the user. Running un-isolated when the operator explicitly configured isolation is NOT an acceptable fallback.
- If only some repos failed → emit a warning line listing them and continue.
- When `ISOLATION_MODE != shared`, emit one line so the operator sees isolation took effect: `⛓ Isolation: {mode} → {branch name or worktree path}`.
- `workers.require_worktree` elevation is **static-at-activation** — resolved once by `--setup`, never mid-run. `auto` (default) elevates `shared → worktree` only when `execute-task` resolves to an external write engine (`codex`/gpt/gemini); `true` always elevates; `false` never elevates (byte-identical to prior behavior). Read-only paths (Branch D `plan-slice`, review challenger) are exempt — only `execute-task` triggers detection. Elevation is warn-and-proceed (never blocks); a false-positive elevation is acceptable, a false-negative is not. To keep `shared` regardless, set `workers.require_worktree: false`.

Branch on `$STATUS`:

- **`refuse`** — emit `$MSG` (lists active runs + example commands) and stop. Do NOT continue.
- **`error`** — emit `$MSG` and stop.
- **`none`** - display the personal reason and stop without mutation. Legacy/global fallback is forbidden.
- **`activate-new`** — register the new run:
  ```bash
  SESSION_ID=$(node "$FORGE_SCRIPTS_DIR/forge-runs.js" --owner-session --host-runtime claude --expected-owner-session '${CLAUDE_SESSION_ID}') || { echo "owner-session-unavailable: current Claude host identity was not attested; stop before registration." >&2; exit 2; }
  node "$FORGE_SCRIPTS_DIR/forge-runs.js" --add --observed-owner --host-runtime claude --expected-owner-session '${CLAUDE_SESSION_ID}' --id "$RUN_ID" --kind "$RUN_KIND" --session "$SESSION_ID" --isolation-mode "$ISOLATION_MODE" --account "${FORGE_ACCOUNT:-}" --worktrees "$WORKTREES_JSON" --branch "${RUN_BRANCH:-}" --cwd "$WORKING_DIR" > /dev/null || { echo "Run registration/update failed; stop before dispatch." >&2; exit 1; }
  echo "$MSG"
  ```
  Then continue to legacy activation (which writes auto-mode-started.txt + alias).
- **`resume`** — emit `$MSG`, keep the explicitly selected `RUN_ID` and observe the current host session. Inspect the target before changing its owner:
  ```bash
  OWNER_RESUME=$(node "$FORGE_SCRIPTS_DIR/forge-runs.js" --inspect-owner-resume "$RUN_ID" --observed-owner --host-runtime claude --expected-owner-session '${CLAUDE_SESSION_ID}' --cwd "$WORKING_DIR") || exit 1
  OWNER_RESUME_STATUS=$(node -e "process.stdout.write(JSON.parse(process.argv[1]).status)" "$OWNER_RESUME")
  OWNER_RESUME_SHA=$(node -e "process.stdout.write(JSON.parse(process.argv[1]).record_sha256)" "$OWNER_RESUME")
  ```
  `same-owner-active` proceeds directly to the strict update below, even if this session owns another run: this command has an explicit target. Hooks without a target still refuse ambiguous ownership.

  For `same-owner-inactive` or `same-owner-file-lock-cleanup-required`, the trusted host first inspects processes, receipts and every possible writer root. Reuse saved results and reconcile remaining writes. Once the workspace is observed quiescent, run the following operation with the freshly inspected snapshot. A pending cleanup must finish before the strict update or any worker launch:
  ```bash
  node "$FORGE_SCRIPTS_DIR/forge-runs.js" --resume-owner "$RUN_ID" --observed-owner --host-runtime claude --expected-owner-session '${CLAUDE_SESSION_ID}' --expected-record-sha256 "$OWNER_RESUME_SHA" --confirm-workspace-quiescent --cwd "$WORKING_DIR" || exit 1
  ```
  `transfer-required` needs the prior owner's actual end and the same process/receipt/root reconciliation. Reuse existing explicit authorization, but do not infer facts from authorization, inactive, mtime, an empty active-run list, imported JSON or this skill. If the host cannot establish those facts, preserve the run and report `owner-resume-owner-stop-attestation-required` or `owner-resume-workspace-quiescent-attestation-required`; do not dispatch or clear claims/questions/receipts. Only after the trusted host actually establishes both facts, use this operation instead of the reactivation command:
  ```bash
  node "$FORGE_SCRIPTS_DIR/forge-runs.js" --resume-owner "$RUN_ID" --observed-owner --host-runtime claude --expected-owner-session '${CLAUDE_SESSION_ID}' --expected-record-sha256 "$OWNER_RESUME_SHA" --confirm-owner-stopped --confirm-workspace-quiescent --cwd "$WORKING_DIR" || exit 1
  ```
  These flags are caller attestations, in the same trust model as claim recovery; they are not automatic OS evidence. The operation rechecks the exact run snapshot, canonical handoff/history, leases, pending transactions, retained claim and file locks under the controller/registry fences. A stale snapshot requires fresh inspection and revalidation of the facts; it is never silently retried. Unknown legacy binding or absent canonical boundary is preserved/refused, not healed or adopted. The prior process may still exist only after its real ownership tenure and possible writers have ended; no in-flight owner is transferred.

  After the selected operation succeeds (or `same-owner-active`), refresh only the metadata resolved for this run:

  ```bash
  SESSION_ID=$(node "$FORGE_SCRIPTS_DIR/forge-runs.js" --owner-session --host-runtime claude --expected-owner-session '${CLAUDE_SESSION_ID}') || { echo "owner-session-unavailable: current Claude host identity was not attested; stop before registration." >&2; exit 2; }
  node "$FORGE_SCRIPTS_DIR/forge-runs.js" --update "$RUN_ID" --observed-owner --host-runtime claude --expected-owner-session '${CLAUDE_SESSION_ID}' --json "{\"session_id\":\"$SESSION_ID\",\"active\":true,\"isolation_mode\":\"$ISOLATION_MODE\",\"worktrees\":$WORKTREES_JSON,\"branch\":\"$RUN_BRANCH\"}" --cwd "$WORKING_DIR" > /dev/null || { echo "Run registration/update failed; stop before dispatch." >&2; exit 1; }
  ```
  `branch` is refreshed here for the same reason `isolation_mode` is: it is what the
  setup just resolved, and a record created before the field existed carries `null`.
  Refreshing this address metadata after ownership is established fills those fields without a migration pass. In `shared` mode
  `$RUN_BRANCH` is empty and the field is written on disk as `""` (this interpolation
  bypasses `add()`'s `|| null`) — `forge-runs.js`'s `withAddressDefaults` normalizes
  `''` to `null` on every read (`get()`/`listAll()`), so it is read back as "no
  branch", never as a fabricated `forge/{id}` and never as Swift's `.some("")`.
  Without this, `forge-hook.resolveBySessionId` won't match — heartbeats fall back to legacy `auto-mode.json` and `runs/{id}.json` becomes stale.

For all non-legacy paths, the `MILESTONE_DIR` for downstream substitution is `.gsd/milestones/$RUN_ID/` (if kind=milestone) or null (if kind=task). Where bash blocks below reference `{M###}`, substitute `$RUN_ID` (`$RUN_ID` may be a legacy `M###` or a timestamp `M-<ts>-<slug>` ID — the substitution is format-agnostic). Workers receive `{M###}` resolved in their prompt header via the dispatch templates.

After registration/update, persist aliases before any dispatch:
```bash
if ! node "$FORGE_SCRIPTS_DIR/forge-personal-context.js" --bind --project "$WORKING_DIR" --id "$RUN_ID" --intent explicit-resume --json; then
  echo "Partial: run $RUN_ID exists, personal binding failed; recover explicitly with this ID." >&2
  exit 1
fi
```

**Regenerate dashboard** after registry change:
```bash
node "$FORGE_SCRIPTS_DIR/forge-dashboard.js" --cwd "$WORKING_DIR" --holder "auto:$RUN_ID" > /dev/null || true
```

**Bootstrap + re-load per-milestone STATE (M004+, CRITICAL — must run before dispatch loop):**

Load context reads only the selected per-milestone STATE to derive the next unit. Bootstrap if absent (brand-new milestone), then re-load:

```bash
if [ -n "$RUN_ID" ] && [ "$RUN_KIND" = "milestone" ]; then
  PER_MILESTONE_STATE=".gsd/milestones/$RUN_ID/$RUN_ID-STATE.md"
  if [ ! -f "$PER_MILESTONE_STATE" ]; then
    # Brand-new milestone: no STATE file. Bootstrap with estimate-milestone phase
    # and the time options enrollment before the first selection.
    mkdir -p ".gsd/milestones/$RUN_ID" "$WORKING_DIR/.gsd/forge"
    node "$FORGE_SCRIPTS_DIR/forge-milestone-time-selection.js" --enroll --source forge-auto \
      --cwd "$WORKING_DIR" --milestone "$RUN_ID" || { echo "Milestone time enrollment failed for $RUN_ID; stop before selection." >&2; exit 1; }
    node "$FORGE_SCRIPTS_DIR/forge-state.js" --create "$RUN_ID" \
      --phase estimate-milestone \
      --next-action "Estimate time options for milestone $RUN_ID via forge-planner" \
      --auto-mode on \
      --isolation-mode "${ISOLATION_MODE:-shared}" \
      --cwd "$WORKING_DIR" > /dev/null || exit 1
    echo "→ Bootstrapped $PER_MILESTONE_STATE (estimate-milestone phase, time options enrolled)"
  fi
  # Override the STATE variable from Load context with per-milestone content.
  # This is the source of truth for `## Dispatch Loop` to derive next_unit.
  STATE=$(cat "$PER_MILESTONE_STATE")
fi
```

For `RUN_KIND=task` runs, STATE is not file-backed (tasks live in `runs/{id}.json` directly per D-M004-12) — `/forge-task` is the canonical entry for those; this skill only handles milestones.

Run identity is mandatory. The registry owns per-run activity and compatibility
aliases; this skill never reads or writes a global alias to select work.

You are the orchestrator. Execute the dispatch loop until the milestone is complete or a stop condition is hit.

**AUTONOMY RULE — CRITICAL:** This is FULLY AUTONOMOUS mode. After each unit completes with `status: done`, proceed IMMEDIATELY to the next unit. Do NOT pause to ask the user if they want to continue. Do NOT ask for confirmation between units. Do NOT summarize progress and wait for input. The ONLY reasons to STOP the loop are: milestone complete, worker returned `blocked`/`partial`, or pause requested. Between units, emit the progress line and move on — nothing else. **Single sanctioned exception:** the review triage gate before `complete-milestone` (see Dispatch guards) MAY ask the user — every slice is done at that point, so arbitrating deferred review items there does not violate this rule.

**COMPACTION RESILIENCE — CRITICAL:** Claude Code may auto-compact the conversation context during a long autonomous run. This is NOT a stopping condition. If you detect that your in-memory variables (`PREFS`, `EFFORT_MAP`, `THINKING_OPUS`, `session_units`, `ALL_MEMORIES`) appear undefined or missing, context was likely compacted. Recovery protocol — execute immediately without telling the user:
1. Refresh the personal snapshot and selected run only; continue only while its loop permits it.
2. Re-read selected per-run STATE, canonical memory projection and CODING-STANDARDS; resolve prefs through the canonical engine with loud failure.
3. Re-initialize all state variables: `PREFS` = `.prefs` from that call, extract EFFORT_MAP and THINKING_OPUS, set `session_units = 0`, re-extract CS sections
4. Continue the dispatch loop from Step 1 immediately
The autonomous loop is active only while the selected run and its loop adapter permit continuation. Context compaction never deactivates it.

**ISOLATION RULE — CRITICAL:** The orchestrator NEVER implements code or modifies project files directly. The tools `Write`, `Edit`, and `Bash` available to the orchestrator exist EXCLUSIVELY for orchestrator bookkeeping: writing `STATE.md`, `events.jsonl`, `auto-mode.json`, `auto-mode-started.txt`, and `continue.md`. Any code change, file creation, or implementation step — no matter how small — MUST happen inside a worker dispatched via `Agent()`. If you find yourself about to use `Edit` or `Write` on a project file, or running implementation commands via `Bash`, STOP immediately: you are violating context isolation. Call `Agent()` instead.

### Verify-mode decision (once, at activation — never mid-loop)

Per-task tests are the defense against self-reported "done", but they can blow memory on a tight
machine and the operator may prefer not to pay them on an exploratory run. Resolve the decision NOW
so the loop never revisits it (spec: `shared/forge-dispatch.md § Verification Gate → Operator
policy`):

```bash
VERIFY_MODE_PREF=$(node "$FORGE_SCRIPTS_DIR/forge-prefs.js" --resolved --key verify.mode --cwd "$WORKING_DIR" 2>/dev/null | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{let m=String(JSON.parse(d).value||'').toLowerCase();process.stdout.write((m==='auto'||m==='ask'||m==='off')?m:'auto')}catch(e){process.stdout.write('auto')}}")
# A stale decision from a PREVIOUS run must never leak into this one.
rm -f "$WORKING_DIR/.gsd/forge/verify-mode.json"
```

- `auto` / `off` → nothing else to do here; the gate self-resolves from prefs (`off` is reported as
  `skipped: "disabled-by-pref"` on every task — visible, never narrated as "tests passed").
- `ask` → this is a **sanctioned pre-loop ask** (like the review triage gate — the loop has not
  started, so the AUTONOMY RULE is not in play). Call `AskUserQuestion` ONCE: "Rodar os testes de
  verificação ao fim de cada task neste run?" with options **Rodar (auto)** — recomendado, o gate
  roda o que a discovery achar — and **Não rodar (off)** — run exploratório / máquina com pouca
  memória; cada task sai marcada `verify: skipped(disabled-by-pref)`. Persist the answer so every
  gate invocation of this run reads it:
  ```bash
  printf '{"mode":"%s","run":"%s","ts":"%s"}' "$ANSWER" "${RUN_ID:-legacy}" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$WORKING_DIR/.gsd/forge/verify-mode.json"
  ```
  Headless (no TTY — `forge-run`/`claude -p`): do NOT block; degrade to `auto` with a stderr note
  (`verify.mode: ask sem TTY — degradado para auto`). Skipping tests must be an explicit human
  choice, never a fallthrough.

### Dispatch Loop

Repeat until stop condition:

#### 1. Derive next unit

**Compact recovery check** — before anything else in each iteration:
```bash
COMPACT_SIGNAL=$(node "$FORGE_SCRIPTS_DIR/forge-owner-transport-window.js" --peek-compact "$WORKING_DIR" "$SESSION_ID") || exit 1
COMPACT_SHA=$(node -e 'process.stdout.write(JSON.parse(process.argv[1])?.sha256 || "")' "$COMPACT_SIGNAL") || exit 1
```
If `COMPACT_SHA` is nonempty:
1. Re-read all context files from disk:
   - Per-run state `.gsd/milestones/{M###}/{M###}-STATE.md` (never the root `.gsd/STATE.md`, which is a generated dashboard) → update `STATE`
   - `PREFS` ← re-resolve via the single `node "$FORGE_SCRIPTS_DIR/forge-prefs.js" --resolved --cwd "$WORKING_DIR"` call (`.prefs`; same loud-stop-on-exit≠0 posture) — NOT a 3-file md re-merge
   - `.gsd/AUTO-MEMORY.md` → update `ALL_MEMORIES`
   - `.gsd/CODING-STANDARDS.md` → re-extract `CS_LINT`, `CS_STRUCTURE`, `CS_RULES`
2. Re-derive `EFFORT_MAP` and `THINKING_OPUS` from the resolved PREFS object
3. Reset `session_units = 0`
3a. Reset `PUSH_AVAILABLE = null` and re-execute `ToolSearch("select:PushNotification")` at the next opportunity (same "not yet probed" semantics as activation — the probe runs once per context window, not once per process)
4. Acknowledge the exact signal after reloading context:
   ```bash
   COMPACT_ACK=$(node "$FORGE_SCRIPTS_DIR/forge-owner-transport-window.js" --ack-compact "$WORKING_DIR" "$SESSION_ID" "$COMPACT_SHA") || exit 1
   ```
   When `acknowledged` is `false`, repeat the compact recovery check before selecting a unit.
5. Emit: `↺ Recovery pós-compactação — retomando de: {next_action from STATE.md}`
6. Continue the loop normally (proceed to derive next unit below)

If `COMPACT_SHA` is empty, proceed to unit selection.

Read `shared/forge-lifecycle.md` section **Milestone selection authority**.
Use the existing controller result in auto mode, or its read-only `--select` CLI
in step mode. Keep the returned milestone/slice/unit identity; do not infer a
second selection from STATE, ROADMAP or PLAN prose.

**Crash detection:** Before dispatching `execute-task`, read `T##-PLAN.md`. If it contains `status: RUNNING`, the previous session crashed mid-task. Warn the user:
> ⚠ Task {T##} was interrupted (status: RUNNING). Re-executing from scratch.
Then proceed with dispatch normally (the executor will overwrite the partial work).

**Dynamic routing:** If `T##-PLAN.md` contains `complexity: heavy`, route `execute-task` to `forge-executor` on opus.

<!-- forge:dispatch:start -->

**Engine, tier, domain, effort, alias, host runtime and worker mode are all resolved in step 1.5 below** by the single `forge-dispatch-resolve.js --json` call. Do NOT resolve any of them here — this block only runs the prefs loud-stop gate and computes the resolver's *file* args (`$PLAN_PATH`, `$ROADMAP_PATH`).

**Prefs gate + resolver args (step 1.45)** — run the M008-CONTEXT #2 prefs loud-stop gate, then set `$PLAN_PATH`/`$ROADMAP_PATH`. As of M012 S02 the **engine decision, tier-chain resolution, domain, effort and alias all collapse into ONE `forge-dispatch-resolve.js` call** made in step 1.5 (a thin caller) — so this block resolves only the *file* inputs to that call. The resolver gate runs before every worker launch. After it allows the dispatch, `WORKER_MODE=native` uses the canonical `Agent()` form and `WORKER_MODE=sidecar` loads Branch C/D. The Codex renderer projects that same fenced native form to `spawn_agent()` and retargets the canonical host argument; routing fields never select a branch by themselves.
> Cross-reference: `shared/forge-dispatch.md § Worker Engine Routing` — canonical guard, native/sidecar state machine, retry/event/refusal contracts, BLOCKER contract, and fallback — plus `scripts/forge-dispatch-resolve.js` (S01). This block is the executable mirror; the mechanics are locked there. `plan-slice` engine routing is **active (S03)**, but Branch D is entered only when `WORKER_MODE == sidecar` (and then uses `DISPATCH_ENGINE` only to choose the adapter). `plan-milestone` is never routed through `workers:`/`routing:` (stays tier `max`/Fable).

```bash
# ── Prefs loud-stop gate (M008-CONTEXT #2) — MUST run before the resolver ─────────
# Canonical per-unit prefs resolution — ONE forge-prefs.js --resolved call (reads the jsonc
# catalog per layer; legacy Markdown without jsonc hard-stops — see shared/forge-prefs-cutover.md;
# NEVER a 3-file `files=[…forge-agent-prefs.jsonc…]` cascade node -e merge, MEM001 M005).
# This explicit gate STAYS even though forge-dispatch-resolve.js also surfaces prefs errors
# (prefs_ok:false → exit 1): a malformed prefs layer must HALT the dispatch, never degrade to a
# fallback value. See shared/forge-dispatch.md § Per-unit prefs resolution.
PREFS_JSON=$(node "$FORGE_SCRIPTS_DIR/forge-prefs.js" --resolved --cwd "$WORKING_DIR")
if [ $? -ne 0 ]; then
  # Loud stop (M008-CONTEXT #2): errors[] ({file,line,message}) on stdout, human hint on stderr.
  # Deactivate the run (same mechanic as the Agent()-failure halt) + surface arquivo+linha+
  # como-corrigir. NEVER degrade to a fallback value on a broken config.
  echo "✗ prefs parse error — dispatch halted (see stderr for arquivo:linha)" >&2
  exit 1
fi
# CRITICAL loud-stop (M008-CONTEXT #2): a nonzero prefs-CLI exit above HALTS the
# dispatch — the `exit 1` fires when this block runs in a shell. In the
# orchestrator loop, mirror the Load-context guard: deactivate this run
# (set auto-mode.json/runs entry inactive, same mechanic as the Agent()-failure
# halt), surface arquivo+linha+como-corrigir from `errors[]`, then STOP the loop.
# Do NOT proceed on a claude/effort-default / any fallback value.

# Resolve ONLY the args the shared resolver needs. No engine/domain/worker/tier/effort parsing
# happens here anymore — forge-dispatch-resolve.js (step 1.5) owns ALL pure resolution and reads
# the PLAN frontmatter + ROADMAP itself. See shared/forge-dispatch.md § Worker Engine Routing.
PLAN_PATH=""
if [ "$unit_type" = "execute-task" ]; then
  PLAN_PATH=".gsd/milestones/${M###}/slices/${S##}/tasks/${T##}/${T##}-PLAN.md"
fi
ROADMAP_PATH=".gsd/milestones/${M###}/${M###}-ROADMAP.md"
# ENGINE / DOMAIN_USED / WORKERS_TIMEOUT / CODEX_MODEL are all resolved by the single
# forge-dispatch-resolve.js call in step 1.5 below (engine-by-route_source decided inside it).
```

**Loud-stop on the per-unit prefs re-resolution above (M008-CONTEXT #2 — NOT a bare comment):** if the `forge-prefs.js --resolved` call at the top of this block exited non-zero, the orchestrator MUST STOP the loop now — exactly as the Load-context guard does: deactivate this run (set `auto-mode.json`/runs entry inactive, same mechanic as the `Agent()`-failure halt), surface arquivo + linha + como-corrigir from `errors[]`, and do **NOT** proceed on `WORKERS_ENGINE=claude` / effort defaults / any fallback value. The `exit 1` inside the guard halts a shell-executed path; this prose halts the orchestrator-interpreted path. `warnings[]` (advisory) never stop — only exit≠0 halts.

`$PLAN_PATH`, `$ROADMAP_PATH` are now set — the *file* inputs the shared resolver reads. `ENGINE`, `$DOMAIN_USED`, `$WORKERS_TIMEOUT`, `$CODEX_MODEL`, `HOST_RUNTIME`, and `WORKER_MODE` are resolved **inside** the single `forge-dispatch-resolve.js` call (step 1.5, engine-by-route_source decided within it; `DISPATCH_ENGINE` remains additive adapter metadata — `gpt→codex`, `gemini→agy`, else `claude`). After the allowance gate, `WORKER_MODE == native` reaches the canonical `Agent()` dispatch. `WORKER_MODE == sidecar` loads Branch C/D for the selected adapter. Thus Claude-host native work is byte-identical, while the rendered Codex-host native path reaches `spawn_agent()` instead of being diverted by model family.

**Dispatch resolution (step 1.5)** — resolve `{engine, model, alias, tier, domain, route_source, chain, chain_len, reason, effort, effort_reason}` for this dispatch via the **single `forge-dispatch-resolve.js --json` call**. This one call folds the former Engine Resolution + Tier Resolution + engine-by-route_source + Effort Resolution + Alias Resolution bash — a thin caller now, all pure resolution lives in the resolver. `route_source` is still `tier_models` on the legacy byte-identical path (no `routing:` block / frontmatter `worker:` not applied), `routing`/`frontmatter` otherwise.
> Cross-reference: `shared/forge-dispatch.md § Tier Resolution` + `§ Worker Engine Routing → Single-call resolver` + `§ Effort Resolution` (algorithm) and `shared/forge-tiers.md` (canonical tables). The resolver internally calls `forge-routing.js` (cross-engine chain), `forge-model-alias.js` (alias), and applies the tier/effort defaults + precedence + risk-escalation + model-cap clamp.

**Auto dispatch refusal boundary (define once, reuse for main, parallel and review-fix resolution):** the current per-run STATE already points at the unit that has not been dispatched, so preserving it is the durable checkpoint. A runtime refusal prints both canonical diagnostics, then deactivates through the existing `## Deactivate auto-mode indicator` boundary. It never retries, changes routing fields, selects another worker, or executes work inline.

```bash
dispatch_refusal_stop() {
  printf '✗ %s\n%s\n' "$DISPATCH_REASON_CODE" "$DISPATCH_HINT" >&2
  # STATE remains at the pre-dispatch unit: this is the restart checkpoint.
  if [ -n "$RUN_ID" ]; then
    node "$FORGE_SCRIPTS_DIR/forge-runs.js" --update "$RUN_ID" --json '{"active":false}' > /dev/null
    node "$FORGE_SCRIPTS_DIR/forge-dashboard.js" --cwd "$WORKING_DIR" > /dev/null || true
  else
    { echo "Missing selected run or run update failed; refusing global fallback" >&2; exit 1; }
  fi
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
ROUTE_JSON=$(node "$FORGE_SCRIPTS_DIR/forge-dispatch-resolve.js" \
  --unit-type "$unit_type" --plan "$PLAN_PATH" --unit-id "$unit_id" \
  --milestone "${RUN_ID:-{M###}}" --roadmap "$ROADMAP_PATH" \
  --host-runtime claude --cwd "$WORKING_DIR" --json)   # host canônico; renderer projeta codex. SEMPRE $WORKING_DIR, nunca $CODE_DIR (MEM018)
if [ $? -ne 0 ]; then
  # prefs_ok:false → resolver exit 1 (M008-CONTEXT #2 loud-stop — mirrors the prefs gate above;
  # both stay). Deactivate the run + surface prefs_errors[]; never proceed on a fallback value.
  echo "✗ dispatch resolver halted (prefs error) — see forge-dispatch-resolve.js prefs_errors" >&2
  exit 1
fi
# Single-parse (diagnóstico 2026-08-23): ONE emitter replaces the 19 per-field
# `node -e "JSON.parse(...)"` spawns this block used to run. The emitter sets:
# MODEL_ID, MODEL_ALIAS, TIER, REASON, DOMAIN_USED, ROUTE_SOURCE, CHAIN_LEN,
# ENGINE, DISPATCH_ENGINE, ENGINE_REASON, EFFORT, EFFORT_REASON, WORKERS_TIMEOUT,
# CODEX_MODEL, SIDECAR_MODEL, THINKING_HEADER, DOMAIN, PLAN_TIER, PLAN_WORKER,
# ROUTING_PRESENT, MODEL_APPLIED_JSON, unit_effort — all eval-safe single-quoted.
eval "$(printf '%s' "$ROUTE_JSON" | node "$FORGE_SCRIPTS_DIR/forge-dispatch-resolve.js" --shell-exports)"
if [ "$DISPATCH_ALLOWED" != "true" ]; then
  dispatch_refusal_stop
  exit 1                         # terminal loop boundary; no worker launch or inline fallback
fi
if [ "$DISPATCH_DECISION" = "advisory" ]; then
  printf '⚠ %s\n%s\n' "$DISPATCH_REASON_CODE" "$DISPATCH_HINT" >&2
  # Advisory is observation only: HOST_RUNTIME/WORKER_MODE/routing fields stay unchanged.
fi
# $ROUTE_JSON.chain carries forward unmodified — consumed by Branch C/D (codex-member cap) and by
# the Failure Taxonomy via `forge-routing.js ... --next-after "$MODEL_ID"` on model_refusal/429/400
# (walks the cross-engine chain → category fallback → ''), BEFORE any cross-tier escalation
# (context_overflow's ladder is separate — re-resolves THROUGH routing at the escalated tier).

# Shadowing warning (risk #3) — routing: configured but not applied (frontmatter/legacy won).
# $ROUTING_PRESENT comes from the contract itself — no second forge-routing.js spawn.
if [ "$ROUTE_SOURCE" != "routing" ] && [ "$ROUTING_PRESENT" = "true" ]; then
  echo "⚠ routing: configurado mas não aplicado (route_source=$ROUTE_SOURCE) — frontmatter/legado venceu para $unit_type/$unit_id" >&2
fi
```
`TIER`, `MODEL_ID`, `MODEL_ALIAS`, `ROUTE_JSON` (with `.chain`), `ROUTE_SOURCE`, `CHAIN_LEN`, `DOMAIN_USED`, `ENGINE`, `ENGINE_REASON`, `EFFORT`, `EFFORT_REASON`, `WORKERS_TIMEOUT`, `CODEX_MODEL`, `SIDECAR_MODEL`, `DISPATCH_ENGINE`, `THINKING_HEADER`, `MODEL_APPLIED_JSON`, `unit_effort`, `HOST_RUNTIME`, `WORKER_ENGINE`, `RESOLVED_WORKER_ENGINE`, `WORKER_MODE`, `DISPATCH_ALLOWED`, `DISPATCH_REASON_CODE`, `DISPATCH_HINT`, and `REASON` are now set. Branch first on `WORKER_MODE`: `sidecar` loads Branch C/D with `$SIDECAR_MODEL`/`$WORKERS_TIMEOUT` + `$ROUTE_JSON.chain`; `native` uses `$MODEL_ID`/`$MODEL_ALIAS` in the canonical `Agent()` call. The runtime axes and the existing tier/routing/effort axes are injected additively into the dispatch event.

> **Thinking guard (Fable 5 + Opus 5):** the resolver emits `$THINKING_HEADER` (`adaptive` when
> `$MODEL_ID` is `claude-fable-5`, or `claude-opus-5` with resolved effort `xhigh`/`max`; else empty).
> When `$THINKING_HEADER` is `adaptive`, inject `thinking: adaptive` in the worker prompt header (or
> omit the `thinking:` line) regardless of the phase's `thinking:` pref — `claude-fable-5` returns
> HTTP 400 on an explicit `thinking: disabled` at any effort, and `claude-opus-5` returns HTTP 400
> when `disabled` is paired with effort `xhigh`/`max` (Opus 4.7/4.8 accept it at any effort).

`unit_effort` (and `$EFFORT`/`$EFFORT_REASON` for the dispatch event) are set by the resolver above. The prompt may carry `effort: {unit_effort}` as diagnostic metadata and, for opus/fable phases, `thinking: {THINKING_OPUS}`. That text never satisfies Claude's effort binding; only an observed per-call Agent effort argument or a fingerprinted matching agent-frontmatter binding does.

The following compatibility batch paragraph applies only to a native primary. Sidecar primaries use the canonical cohort protocol below and must not use this native batch computation.

**Batch determination (step 1.6 — execute-task only):** When `unit_type == execute-task`, the dispatch is no longer strictly single-task. Invoke `scripts/forge-parallelism.js` to compute a **ready batch** — a set of tasks in the active slice whose `depends:[]` are satisfied AND whose `writes:[]` don't overlap with each other.

**Canonical batch decision first (issue 343, auto mode only).** The adapter's `next` already applied the controller's durable decision for this `execute-task` selection; this step only consumes it:
- Action `dispatch-batch` (reason `batch-ready`): `controller_result.details.dispatch_batch` names the published immutable manifest of a **sidecar primary** and its independent ready sidecar siblings (`batch_id`, `manifest_ref`, `manifest_sha256`, `replay`, `slice`, `primary`, `limits`, `members`, `excluded`). The snapshot holds it as `current_batch` and keeps `current_unit` empty. Do not run `forge-parallelism.js`, the per-task resolution or any branch of step 4 for it: follow **§ 4-C. Sidecar cohort flow**.
- Action `dispatch`: the single path. `controller_result.details.batch` records `{decision: 'single', reason_code}` with one closed reason (for example `primary-native`, `single-candidate`, `legacy-plan-sequential`, `dependency-unmet`, `writes-overlap`, `roots-limit`, `svn-isolation-unavailable`, `materialization-unsupported`). A **sidecar** primary on this path dispatches alone: `BATCH = [{id: unit_id}]` and Branch C, never siblings borrowed from `forge-parallelism.js`. Only a **native** primary keeps the existing native batch below, and that batch launches only its native entries.

`forge-parallelism.js` stays a read-only compatibility picker: it creates no cohort, begin, lease or claim, and its output never overrides, extends or re-routes the controller's decision. Models, tiers, efforts and routes stay exactly as the resolver returned them for each task.

```bash
SLICE_PLAN=".gsd/milestones/${M###}/slices/${S##}/${S##}-PLAN.md"
MAX_CONCURRENT=$(node -e "
  let p={};try{p=JSON.parse(require('fs').readFileSync('.gsd/prefs-resolved.json','utf8'));}catch(e){}
  process.stdout.write(String((p.parallelism && p.parallelism.max_concurrent) || 3));
")
BATCH_JSON=$(node "$FORGE_SCRIPTS_DIR/forge-parallelism.js" --slice-plan "$SLICE_PLAN" --max-concurrent "$MAX_CONCURRENT")
echo "$BATCH_JSON"
```

Parse the JSON. Field semantics:

| `mode` | Meaning | Action |
|--------|---------|--------|
| `parallel` | `batch.length ≥ 2` — multiple ready tasks, no `writes` conflicts | Native primary only: native parallel dispatch (Step 4-P). A sidecar primary ignores it (single Branch C, or § 4-C when the adapter returned `dispatch-batch`) |
| `single` | `batch.length == 1` — modern plan, only one task currently ready | Single dispatch path (Step 4 branch A) |
| `legacy` | At least one task in slice is missing `depends` or `writes` frontmatter | Single dispatch with `batch[0]` — preserves behavior for genuine pre-parallelism plans. Newly generated plans never reach this mode: the owner gate refuses missing/invalid declarations first (`shared/forge-plan-gate.md § New task declarations`) |
| `blocked` | Pending tasks exist but none have satisfied deps (or all ready tasks were filtered out) | Error — emit `reason` to user, deactivate auto-mode, stop loop |
| `none` | All tasks complete | Advance STATE, re-derive unit_type (should flip to `complete-slice`) |
| `error` | Script crash | Stop loop, surface reason |

Store the parsed batch as `BATCH = [{id, planPath}, ...]`. For non-execute-task unit_types, treat `BATCH = [{id: unit_id, planPath: (n/a)}]` implicitly — the rest of the flow below is unchanged for them.

When `mode == "parallel"`, emit one line so the user sees the parallelism in action:
```
⇉ Batch paralelo: T01, T02, T03 (3 independent tasks ready)
```

When `mode == "legacy"`, emit one line (the first time per slice — not every iteration):
```
↻ Legacy plan — dispatching sequentially (no depends/writes frontmatter)
```

**Per-task resolution (parallel only):** If `BATCH.length > 1`, the dispatch resolution block above resolved for `$PLAN_PATH` of the **first** task. Before building prompts, re-run the canonical call once per task and store the complete result by task ID. `ENTRY_ID` and `ENTRY_PLAN_PATH` below are the fields from the current `BATCH` entry. The export is only a one-pass parser; it never receives `--host-runtime`. The allowance gate is immediately after that export and precedes prompt rendering, timeline creation, or launch for the batch.

```bash
declare -A BATCH_ROUTE_JSON BATCH_HOST_RUNTIME BATCH_WORKER_MODE BATCH_DISPATCH_ALLOWED
declare -A BATCH_RESOLVED_WORKER BATCH_DISPATCH_ENGINE BATCH_ENGINE BATCH_MODEL_ID
declare -A BATCH_TIER BATCH_REASON BATCH_DOMAIN_USED BATCH_ROUTE_SOURCE BATCH_CHAIN_LEN
declare -A BATCH_EFFORT BATCH_EFFORT_REASON BATCH_UNIT_EFFORT
for ENTRY in "${BATCH[@]}"; do
  # Bind ENTRY_ID/ENTRY_PLAN_PATH from ENTRY before this call; never reuse another task's path.
  ENTRY_ROUTE_JSON=$(node "$FORGE_SCRIPTS_DIR/forge-dispatch-resolve.js" \
    --unit-type execute-task --plan "$ENTRY_PLAN_PATH" --unit-id "$ENTRY_ID" \
    --milestone "${RUN_ID:-{M###}}" --roadmap "$ROADMAP_PATH" \
    --host-runtime claude --cwd "$WORKING_DIR" --json)
  [ $? -eq 0 ] || { echo "✗ dispatch resolver halted for $ENTRY_ID" >&2; exit 1; }
  ENTRY_EXPORTS=$(printf '%s' "$ENTRY_ROUTE_JSON" | node "$FORGE_SCRIPTS_DIR/forge-dispatch-resolve.js" --shell-exports)
  [ $? -eq 0 ] || { echo "✗ dispatch resolver exports invalid for $ENTRY_ID" >&2; exit 1; }
  eval "$ENTRY_EXPORTS"
  if [ "$DISPATCH_ALLOWED" != "true" ]; then
    dispatch_refusal_stop
    exit 1                       # whole auto run stops; no partial native batch may launch
  fi
  if [ "$DISPATCH_DECISION" = "advisory" ]; then
    printf '⚠ %s\n%s\n' "$DISPATCH_REASON_CODE" "$DISPATCH_HINT" >&2
    # Advisory never mutates this task's resolved route.
  fi
  BATCH_ROUTE_JSON["$ENTRY_ID"]="$ENTRY_ROUTE_JSON"
  BATCH_HOST_RUNTIME["$ENTRY_ID"]="$HOST_RUNTIME"
  BATCH_WORKER_MODE["$ENTRY_ID"]="$WORKER_MODE"
  BATCH_DISPATCH_ALLOWED["$ENTRY_ID"]="$DISPATCH_ALLOWED"
  BATCH_RESOLVED_WORKER["$ENTRY_ID"]="$RESOLVED_WORKER_ENGINE"
  BATCH_DISPATCH_ENGINE["$ENTRY_ID"]="$DISPATCH_ENGINE"
  BATCH_ENGINE["$ENTRY_ID"]="$ENGINE"
  BATCH_MODEL_ID["$ENTRY_ID"]="$MODEL_ID"
  BATCH_TIER["$ENTRY_ID"]="$TIER"
  BATCH_REASON["$ENTRY_ID"]="$REASON"
  BATCH_DOMAIN_USED["$ENTRY_ID"]="$DOMAIN_USED"
  BATCH_ROUTE_SOURCE["$ENTRY_ID"]="$ROUTE_SOURCE"
  BATCH_CHAIN_LEN["$ENTRY_ID"]="$CHAIN_LEN"
  BATCH_EFFORT["$ENTRY_ID"]="$EFFORT"
  BATCH_EFFORT_REASON["$ENTRY_ID"]="$EFFORT_REASON"
  BATCH_UNIT_EFFORT["$ENTRY_ID"]="$unit_effort"
done
```

These maps are immutable dispatch inputs for the rest of this batch. Security checks still loop over every task. Partition delivery by `BATCH_WORKER_MODE[$ENTRY_ID]`: all `native` entries use the projected native batch mechanism. A `sidecar` entry is never launched from a native batch window, neither concurrently nor serially afterwards: remove it from `BATCH` before the security and claim gates below, keep its resolved route unchanged and let the controller's next canonical selection return it (single Branch C, or its cohort in § 4-C). When only the native primary remains, `BATCH.length == 1` and the single-task native flow applies. Never read the scalar values left by the last loop iteration to choose a task's route or write its event.

**Risk radar gate (plan-slice only):** If `unit_type == plan-slice` and the slice is tagged `risk:high` in ROADMAP, check if `S##-RISK.md` already exists. If not:
```
mkdir -p .gsd/milestones/{M###}/slices/{S##}
Skill({ skill: "forge-risk-radar", args: "{M###} {S##}" })
```
This runs the risk assessment in the current context before the plan-slice agent is dispatched. The produced `S##-RISK.md` will be injected into the worker prompt.

**Security gate (execute-task only):** If `unit_type == execute-task`, run this check for **each task in `BATCH`** (when `BATCH.length > 1`, iterate through every batch member; when `BATCH.length == 1`, run once for the single task).

For each task T## in BATCH: scan the corresponding `T##-PLAN.md` content for security-sensitive keywords using the canonical word-boundary pattern + narrow exception list in `shared/forge-dispatch.md § Security Gate — Keyword Pattern` (formula-once source — do not restate the regex here).

If the base pattern matches (and no exception suppresses it) AND `T##-SECURITY.md` does not already exist in that task's directory:
```
Skill({ skill: "forge-security", args: "{M###} {S##} {T##}" })
```
The produced `T##-SECURITY.md` will be injected into that task's worker prompt as `## Security Checklist`. Skills run in the orchestrator context — loop them serially (fast enough; each is short) before dispatching the batch in parallel.

**Cross-run claim gate (step 1.7 — execute-task and review-fix; enforcement resolved BY THE MODULE from `parallelism.claim_gate`, `advisory` on debut):** If `unit_type == execute-task`, before dispatching, fence every task in `BATCH` against the write claims of every other active run sharing the same `CODE_DIR`. Authoritative spec: `shared/forge-claim-gate.md` — this block only **invokes** it; the decision table, the causes and the escalation procedure are formula-once there and are never restated here (S04-PLAN contract #1). This gate is distinct from the Overlap advisory right below: that one is a **post-work, pre-merge signal** (touch/overlap, advisory, never blocks); this one is a **pre-dispatch fence** (claim, enforcing, stops the unit).

Batch order (spec § Step 1 — fixed, not an implementation detail): (1) record the union of the whole ready `BATCH` first, as one claim, before evaluating anything; (2) evaluate per task, each against the counterpart universe; (3) drop every task whose decision is not `proceed`; (4) re-record the union of the survivors.

```bash
FORGE_SCRIPTS_DIR=$([ -f scripts/forge-claim-gate.js ] && echo scripts || echo "${FORGE_HOME:-$HOME/.forge-agent}/scripts")

# B2: resolve every selected plan from the actual isolation result BEFORE the
# union claim. Never infer a path from branch/root or reuse a preceding unit.
# Different physical roots require the schema-v2 claim path; stop this legacy
# single-root batch instead of choosing one root or recording code_dir:null.
# Médio 2 (PR #110): the value travels QUOTED. `$GATE_CODE_DIR_FLAG` unquoted word-split a CODE_DIR
# containing a space, producing a truncated `code_dir` -> fabricated `different-code-dir` -> the pair
# left scope -> silent `proceed`. The canonical shape is the spec's own: `${CODE_DIR:+--code-dir "$CODE_DIR"}`.
GATE_PLANS=$(node -e "process.stdout.write(JSON.stringify(process.argv.slice(1)))" "${BATCH_PLAN_PATHS[@]}") || exit 1
GATE_ROOT=$(node "$FORGE_SCRIPTS_DIR/forge-code-dir.js" --resolve --iso-result "$ISO_RESULT" \
  --claim-plans-json "$GATE_PLANS" --run "$RUN_ID" --cwd "$WORKING_DIR") || exit 1
GATE_CODE_DIR=$(node -e "const r=JSON.parse(process.argv[1]);if(!['ok','shared'].includes(r.status)||!r.code_dir)process.exit(1);process.stdout.write(r.code_dir)" "$GATE_ROOT") || exit 1

# Claim extraction, used by every union computation below. `--evaluate` and `--check-only` both carry
# `.claim` (the derived, normalised claim). FAIL CLOSED: a missing/invalid `.claim.paths` exits != 0
# and is NEVER swallowed into `[]` — an empty union is an absent fence, not a permissive one.
EXTRACT_CLAIM_PATHS='let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const j=JSON.parse(d);if(!j.claim||!Array.isArray(j.claim.paths))throw new Error("resultado sem claim.paths");process.stdout.write(JSON.stringify(j.claim.paths))}catch(e){process.stderr.write("claim-gate: derivação do claim falhou — "+e.message+"\n");process.exit(1)}})'
UNION_ADD='const a=JSON.parse(process.argv[1]),b=JSON.parse(process.argv[2]);process.stdout.write(JSON.stringify(Array.from(new Set([...a,...b]))))'

# claim_union <plan path…> -> JSON array on stdout; exit != 0 on any failed derivation (fail closed).
claim_union() {
  local ACC="[]" P ONE
  for P in "$@"; do
    ONE=$(node "$FORGE_SCRIPTS_DIR/forge-claim-gate.js" --evaluate --plan "$P" \
      --run "$RUN_ID" --cwd "$WORKING_DIR" --json | node -e "$EXTRACT_CLAIM_PATHS") || return 1
    ACC=$(node -e "$UNION_ADD" "$ACC" "$ONE") || return 1
  done
  printf '%s' "$ACC"
}

# record_union <unit label> <JSON array of paths> — the visible fence, verified.
record_union() {
  local CSV; CSV=$(node -e "process.stdout.write(JSON.parse(process.argv[1]).join(','))" "$2") || return 1
  node "$FORGE_SCRIPTS_DIR/forge-claim-gate.js" --claim-and-check --paths "$CSV" --source manual \
    --run "$RUN_ID" --unit "$1" ${GATE_CODE_DIR:+--code-dir "$GATE_CODE_DIR"} --ready-alternatives 0 \
    --cwd "$WORKING_DIR" --json > /dev/null
}

# 1. Union of the whole ready batch, recorded BEFORE any evaluation (visible fence, contract #6).
BATCH_IDS_CSV=$(node -e "process.stdout.write(process.argv.slice(1).join(','))" "${BATCH_TASK_IDS[@]}")
BATCH_UNION_PATHS=$(claim_union "${BATCH_PLAN_PATHS[@]}")   # BATCH_PLAN_PATHS = "$WORKING_DIR/${ENTRY_PLAN_PATH}" of every ENTRY
UNION_EXIT=$?
if [ "$UNION_EXIT" -ne 0 ] || ! record_union "BATCH:$BATCH_IDS_CSV" "$BATCH_UNION_PATHS"; then
  echo "⛔ Claim gate indisponível: a união do batch não pôde ser derivada/gravada — block/gate-unavailable. Nenhum dispatch." >&2
  # Sentinel + explicit drop (see the per-task branch below for why a comment is not enough here).
  CLAIM_GATE_DECISION=block
  CLAIM_GATE_CAUSE=gate-unavailable
  BATCH=()   # explicit drop — § Step 4 (checkpoint + deactivate). STOP.
fi

# 2. Evaluate per task with --check-only, --ready-alternatives = (tasks ready remaining in BATCH − 1).
#    --check-only (NOT --claim-and-check): it evaluates and emits the event while PRESERVING the union
#    recorded in step 1. `recordClaim` is a single slot, so a per-task record here would destroy the
#    fence two lines after writing it and each task would be confronted against itself only.
#    --wait is passed UNCONDITIONALLY: the module polls only when the decision is `block`, which is
#    behaviourally identical to "when the effective posture is block" — and the consumer must not
#    pre-read the posture pref (spec § Step 0).
REMAINING=$(( ${#BATCH[@]} - 1 ))
for ENTRY in "${BATCH[@]}"; do   # ENTRY = {id: T##, planPath}
  GATE_JSON=$(node "$FORGE_SCRIPTS_DIR/forge-claim-gate.js" --check-only --wait \
    --run "$RUN_ID" --unit "execute-task/${ENTRY_ID}" --source plan-writes \
    --plan "$WORKING_DIR/${ENTRY_PLAN_PATH}" ${GATE_CODE_DIR:+--code-dir "$GATE_CODE_DIR"} \
    --ready-alternatives "$REMAINING" --cwd "$WORKING_DIR" --json)
  GATE_EXIT=$?
  REMAINING=$((REMAINING - 1))
  # Fail-closed (spec § Fail-closed): exit != 0 or non-JSON stdout -> block/gate-unavailable, LOUD.
  if [ "$GATE_EXIT" -ne 0 ] || ! printf '%s' "$GATE_JSON" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{JSON.parse(d);process.exit(0)}catch(e){process.exit(1)}})"; then
    echo "⛔ Claim gate indisponível (exit $GATE_EXIT) para ${ENTRY_ID} — tratando como block/gate-unavailable. Nenhum dispatch." >&2
    # Sentinel + explicit drop. NOT a bare comment (same rule as the isolation-setup precedent above):
    # in THIS skill a task stays in BATCH by default, so falling through a gate failure would DISPATCH.
    # The assignments below remove that default; the bold halt paragraph after this fence is what the
    # sentinel then makes reachable — it never depends on a comment to carry the halt.
    CLAIM_GATE_DECISION=block
    CLAIM_GATE_CAUSE=gate-unavailable
    SURVIVOR_IDS=(); SURVIVOR_PLAN_PATHS=(); BATCH=()   # explicit drop: no task survives an unavailable gate
    BATCH_CHANGED=1
    break   # § Step 4 (checkpoint + deactivate this run). STOP — never dispatch.
  fi
  # Médio 1 (PR #110): the keep/drop branch is a STATEMENT, never prose. A HEALTHY gate returning
  # `block` used to depend on the model reading a comment, and in THIS skill a task stays in BATCH by
  # default — so an unread comment DISPATCHED. `advised_action` (never `decision`) is what reaches the
  # dispatch: the module owns the advisory/enforcing axis (spec § Step 0, § Enforcement) and the
  # consumer never re-reads the pref. `decision` survives only to pick the message.
  ADVISED=$(node -e "process.stdout.write(JSON.parse(process.argv[1]).advised_action||'')" "$GATE_JSON")
  DECISION=$(node -e "process.stdout.write(JSON.parse(process.argv[1]).decision||'')" "$GATE_JSON")
  SUPPRESSED=$(node -e "process.stdout.write(JSON.parse(process.argv[1]).suppressed_action||'')" "$GATE_JSON")
  case "$ADVISED" in
    dispatch) SURVIVOR_IDS+=("$ENTRY_ID"); SURVIVOR_PLAN_PATHS+=("$ENTRY_PLAN_PATH") ;;
    *)        BATCH_CHANGED=1 ;;   # includes empty/unknown advised_action — default DROP
  esac
  # The echo is keyed on the real verdict, and names the suppression when advisory let it through.
  # `[advisory]` means the fence computed a refusal and did NOT act on it — never silent.
  PREFIX=""; [ -n "$SUPPRESSED" ] && PREFIX="⚠ [advisory] "
  case "$DECISION" in
    proceed) ;;
    defer)   echo "${PREFIX}⤳ ${ENTRY_ID} adiada — claim overlap com run $(node -e "process.stdout.write(((JSON.parse(process.argv[1]).counterparts||[])[0]||{}).id||'?')" "$GATE_JSON")" ;;
    block)   echo "${PREFIX}⛔ ${ENTRY_ID} bloqueada — claim overlap. Sob enforcing o módulo já pollou até o teto (--wait). Se .escalation estiver setada -> § Step 4 (Account Handoff form)." ;;
    refuse)  echo "${PREFIX}⛔ ${ENTRY_ID} recusada — causa: $(node -e "process.stdout.write(JSON.parse(process.argv[1]).cause||'?')" "$GATE_JSON"). Não retentar (esperar não conserta)." ;;
  esac
  # Echo the 3 `.not_covered` boundaries once per slice (first execution of this gate in the session).
done

# 3./4. Drop non-proceed tasks and re-record the union of the SURVIVORS, so the persisted claim
# describes what will actually run (spec § Step 1, items 3 and 4). Leaving the original union in place
# would block counterparts on files this run already decided not to touch.
if [ "$BATCH_CHANGED" = "1" ]; then
  if [ ${#SURVIVOR_IDS[@]} -eq 0 ]; then
    # ZERO SURVIVORS — named, not implicit: nothing will be dispatched this pass, so this run must hold
    # NO fence. The claim is cleared (S03 primitive), and the loop moves to the next unit / stops per
    # the decision that emptied the batch.
    node "$FORGE_SCRIPTS_DIR/forge-write-claim.js" --clear "$RUN_ID" --cwd "$WORKING_DIR" \
      || echo "⚠ claim do batch vazio não pôde ser liberado — a cerca da união segue persistida" >&2
    echo "⤳ Nenhuma task sobreviveu ao claim gate — claim liberado, nada despachado neste passe."
  else
    SURVIVOR_IDS_CSV=$(node -e "process.stdout.write(process.argv.slice(1).join(','))" "${SURVIVOR_IDS[@]}")
    SURVIVOR_UNION_PATHS=$(claim_union "${SURVIVOR_PLAN_PATHS[@]}")
    UNION_EXIT=$?
    if [ "$UNION_EXIT" -ne 0 ] || ! record_union "BATCH:$SURVIVOR_IDS_CSV" "$SURVIVOR_UNION_PATHS"; then
      echo "⛔ Claim gate indisponível: a união dos sobreviventes não pôde ser regravada — block/gate-unavailable." >&2
      # Sentinel + explicit drop (see the per-task branch above for why a comment is not enough here).
      CLAIM_GATE_DECISION=block
      CLAIM_GATE_CAUSE=gate-unavailable
      BATCH=()   # explicit drop — § Step 4 (checkpoint + deactivate). STOP.
    fi
  fi
fi
```

**Escalation (`wait-ceiling`/`defer-cap`, or any `block`/`refuse` that stops a run):** follow spec § Step 4 in the **Account Handoff Procedure** form (below) — checkpoint (`continue.md`), deactivate this run (same deactivation the pause path uses — the event was already written by `--claim-and-check`, do not hand-write a second line), emit the actionable message naming the counterpart run, cause, paths and the three legitimate exits from the spec. **The loop STOPS, it never dispatches** — this is the same CRITICAL rule as the isolation-setup and Account Handoff failures above: when dispatch cannot happen, stop and surface, executing inline is never a fallback.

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
3. Execute the procedure in **`shared/forge-review.md`** with `MODE = auto`:
   > Antes de despachar cada agente (Challenge e Defense abaixo), exiba o **Spawn Liveness Banner** referenciado em `shared/forge-dispatch.md § Spawn Liveness Banner` com duração estimada para `review-challenger` / `review-advocate`.
   - **Engine** (`shared/forge-review.md § Engine workflow`): se `engine: workflow` e a tool `Workflow` estiver no seu tool list (introspecção — NÃO ToolSearch), os três dispatches abaixo (Challenge/Defense/Rebuttal) são substituídos por UMA invocação Workflow; em tool ausente ou erro → fallback agents com warning + evento `review-engine-fallback`. O render do Step 6 e os Steps 7a/7b/8 não mudam.
   - Challenge → `Agent({ subagent_type: 'forge-reviewer', … })`
   - Defense → `Agent({ subagent_type: 'forge-advocate', … })` — pass `DEFENSE_FILE` (crash rail, `shared/forge-review.md § Step 3`); a defense that comes back missing/short/scoreboard-only is **salvaged from that file** before `review-advocate-unavailable` may be emitted.
   - Rebuttal × `rounds` → `forge-reviewer` in rebuttal mode (DEFENSE injected)
   - The native `model:` of `forge-advocate`/`forge-reviewer` comes exclusively from resolved `$ADVOCATE_ALIAS`/`$NATIVE_CHALLENGER_ALIAS`; `$CHALLENGER_MODEL` belongs only to the external challenger. Preserve its original value as history after fallback; literals are a violation detected by `forge-review-audit.js`.
   - Resolve (Step 5 truth table), write `{S##}-REVIEW.md` (Step 6).
   - **CONCEDED items → fix now (Step 7a):** immediately before either a slice `review-fix/{S##}` or the milestone `review-fix/{M###}-triage`, resolve and gate the repair dispatch with the same canonical host seam:
     ```bash
     RF_ROUTE_JSON=$(node "$FORGE_SCRIPTS_DIR/forge-dispatch-resolve.js" \
       --unit-type review-fix --unit-id "$RF_UNIT_ID" --milestone "${RUN_ID:-{M###}}" \
       --host-runtime claude --cwd "$WORKING_DIR" --json)
     [ $? -eq 0 ] || { echo "✗ review-fix resolver halted" >&2; exit 1; }
     RF_EXPORTS=$(printf '%s' "$RF_ROUTE_JSON" | node "$FORGE_SCRIPTS_DIR/forge-dispatch-resolve.js" --shell-exports)
     [ $? -eq 0 ] || { echo "✗ review-fix resolver exports invalid" >&2; exit 1; }
     eval "$RF_EXPORTS"
     if [ "$DISPATCH_ALLOWED" != "true" ]; then
       dispatch_refusal_stop
       exit 1                     # enforcing runtime refusal stops auto; review is not launched inline
     fi
     if [ "$DISPATCH_DECISION" = "advisory" ]; then
       printf '⚠ %s\n%s\n' "$DISPATCH_REASON_CODE" "$DISPATCH_HINT" >&2
       # Advisory continues with the exact resolved host/mode/model fields.
     fi
     RF_ROUTE_JSON_SAVED="$RF_ROUTE_JSON"
     RF_HOST_RUNTIME="$HOST_RUNTIME"; RF_WORKER_MODE="$WORKER_MODE"; RF_DISPATCH_ALLOWED="$DISPATCH_ALLOWED"
     if [ "$RF_WORKER_MODE" = "sidecar" ] && [ "$RESOLVED_WORKER_ENGINE" != "claude" ] && [ "$RESOLVED_WORKER_ENGINE" != "codex" ]; then
       DISPATCH_REASON_CODE="unsupported-sidecar-unit"
       DISPATCH_HINT="review-fix sidecar existe só para as engines claude e codex (engine: ${RESOLVED_WORKER_ENGINE:-vazia}); nenhum fixer foi lançado."
       dispatch_refusal_stop
       exit 1
     fi
     ```

     Política executável de review-fix (`shared/forge-review.md § Política executável de review-fix`, `review-fix-policy-v1`) na fronteira `slice`; a triagem do Step 9 segue a regra própria descrita no gate de triagem abaixo:
     1. Classifique os concedidos antes do ciclo. Monte o `verdict` de cada R# a partir do Step 5 (ou do retorno do Engine workflow) e decida pela CLI, nunca pela prosa:
        ```bash
        node "$FORGE_SCRIPTS_DIR/forge-review-policy.js" --classify --input "$RF_VERDICTS_FILE"
        ```
     2. Com `ask_in_auto: pause`, faça antes as perguntas do Step 7b: cada resposta `Refatorar agora` entra no mesmo ciclo com `basis: operator-decision`. Com `defer` não há resposta e o item segue para o Step 9.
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

     Set `RF_UNIT_ID` to `{S##}` for Step 7a and `{M###}-triage` for Step 9. Only after this runtime gate, run the cross-run claim gate exactly as `shared/forge-review.md § Step 7a` prescribes (it in turn references `shared/forge-claim-gate.md § Step 1` for the `--conceded` claim derivation — the path derivation is not repeated here). With the claim-gate decision `proceed`: when `WORKER_MODE == sidecar` (engine claude|codex) run `shared/forge-review.md § Sidecar review-fix branch` from `RF_ROUTE_JSON_SAVED` (boundary `slice` or `milestone-triage`; the adapter publishes the per-R# lines, a failure defers the items without blocking and without fallback); when `WORKER_MODE == native` first run `forge-review-fix.js --prepare-native` exactly as
`shared/forge-review.md § Mandatory native preparation (before build/invoke)` prescribes,
with explicit VCS and items including `verify_paths`. Stop the fixer before build/invoke
on failure; retain the exact output as `nativePreparation` with `rawResult` for
`--accept-native` (no reconstructed snapshot). Re-derive/re-gate legacy claims; SVN
allows only `auto_commit:false`. Native SVN preparation uses the bounded claim-container plus protected-metadata profile from that section. Retain its immutable scope through acceptance; never substitute a whole-checkout snapshot, recursive root SVN command or global svnversion. Reproduce capture failures only in tiny temporary SVN labs; preserve caches and running watchers. Then build review-fix through `buildNativeInvocation` from the saved route and active capabilities, invoke its returned tool/arguments unchanged and validate with `forge-review-fix.js --accept-native`. A runtime refusal uses the auto stop boundary above; it is not the review gate's non-blocking worker-unavailability case.
   - **OPEN items → posture (Step 7b):** `ask_in_auto: defer` (default) marks each `**Decisão:** deferido → triagem no fim da milestone` and continues WITHOUT pausing — they are guaranteed to surface at the milestone-final triage gate below. `pause` (opt-in) asks per-slice via `AskUserQuestion`.
   - Append the `review` event to `events.jsonl` (Step 8).
4. The gate **never blocks on a review-worker throw** — any `Agent()` throw is recorded and the loop proceeds to `complete-slice` regardless. An enforcing resolver refusal is different: it occurs before launch, invokes `dispatch_refusal_stop`, and terminates the auto loop without inline work.
   - On throw, follow `shared/forge-review.md § Agent unavailability (review-agent-unavailable)`: retry first via `shared/forge-dispatch.md § Retry Handler`; if the agent stays unavailable, emit `review-agent-unavailable` (`review-advocate-unavailable` | `review-challenger-unavailable`) — **never** the CRITICAL failure path of Step 5 below.

   > **REGRA CRÍTICA:** o orquestrador NUNCA produz veredito de review no lugar de um agente indisponível — nem defesa, nem réplica, nem julgamento de objeção alheia. A única ação permitida é registrar a indisponibilidade e escalar ao humano (interativo) ou deferir à triagem final (auto).

   - **Política deste modo (`MODE = auto`):** advogado indisponível — **só depois** de a salvage do `DEFENSE_FILE` não render nenhum veredito (`shared/forge-review.md § Step 3`) — ⇒ objeções ficam `open` cruas, Rebuttal é PULADO, e cada uma é deferida (`**Decisão:** deferido → triagem no fim da milestone`) — o loop **não pausa**, e a triagem final da milestone as apresenta ao operador. Challenger indisponível ⇒ `{S##}-REVIEW.md` mínimo registrando a indisponibilidade (proibido renderizar como limpo — ausência de review não é aprovação) e segue para `complete-slice`.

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

The snapshot is written to `.gsd/forge/` on purpose — shell variables do not survive between Bash calls. `--gsd-dir` and `--run` are **not optional here** (item #112): `--cwd` is the `CODE_DIR`, so without `--gsd-dir` the baseline lands inside the worktree — against the `.gsd/**`-stays-in-the-workspace convention, and as an untracked file that can make `cleanupWorktreeOne` report `skipped (dirty)`; and without `--run` two runs closing the same `{S##}` in one workspace share a file, so one run's baseline answers for the other. The baseline is **spent by the verify** — call `--snapshot` immediately before every dispatch, never once for several verifies, or the second one reports `inconclusive` (never `clean`). Exit `3` = violation (moved checkout, advanced default branch, or new merge commit): print it LOUDLY, append a `slice-git-violation` event, and **suppress any push for the rest of this run** regardless of `auto_push` — nothing is pushed yet, so `git reset --hard` on the default branch still recovers it. A violation is one of the few conditions worth surfacing mid-loop: an incomplete milestone on the default branch, or a checkout left outside the isolation branch, corrupts every subsequent slice. Verdict `inconclusive` means nothing was measurable and **must not** be read as clean. The guard never blocks the loop; it reports.

**Review triage gate (before complete-milestone):** If `unit_type == complete-milestone`, run the **milestone-final triage** (`shared/forge-review.md § Step 9`) BEFORE dispatching `forge-completer` — i.e., before the milestone is finalized "de fato" (final close-out, LEDGER entry, cleanup):

1. Scan all `{S##}-REVIEW.md` under `.gsd/milestones/{M###}/slices/*/` for pending items: `Decisão: deferido → triagem no fim da milestone`, `Correção: falhou — deferida para triagem final`, `Correção: não aplicada — deferida para triagem final (<motivo>)` (concedido sem fix-now ou recusado por teto, orçamento ou política), or legacy `Decisão: deferido (auto-mode)`.
2. Zero pending → skip silently and dispatch `complete-milestone` normally.
3. Otherwise **fire push (call-site 2):** use Push helper with message `"Forge {RUN_ID} — {N} item(ns) de review aguardam sua triagem antes de fechar a milestone."` (N = count of pending items). Then print the digest table (slice · R# · path:line · objeção · status) and triage each item via `AskUserQuestion` (batched up to 4, header `Review M###`): `Manter abordagem atual` / `Refatorar agora` / `Criar follow-up`.
4. `Refatorar agora` items → ONE `review-fix/{M###}-triage` dispatch to `forge-executor` (nothing has been integrated at this point — the fix commits on the still-checked-out `forge/{run}` branch). **Before dispatching**, set `RF_UNIT_ID={M###}-triage`, run the canonical review-fix resolver/export/allowance gate above, then run the cross-run claim gate exactly as `shared/forge-review.md § Step 9` prescribes (it references `shared/forge-claim-gate.md § Step 1` for the `--conceded` claim derivation of the triage items — not repeated here); launch only after both gates allow it. Esta é a decisão explícita do operador: a fronteira `milestone-triage` fica fora do filtro corrigir-agora e do teto por slice, é admitida com `counted:false` e registrada, continua num único despacho agrupado e, depois dele, roda só a verificação dirigida (§ Política executável de review-fix). Write every decision back into the R#'s `**Decisão:**` line; `Criar follow-up` items create an item per `shared/forge-review.md § Item capture` (source `review/{S##}/{R#}`, status `inbox`, provenance from the digest row) and append ONLY the pointer line `- {I-id} — {title}` to `.gsd/KNOWLEDGE.md § Review follow-ups` (create the section if missing — this survives `milestone_cleanup`; the item is the single destination for full content).
5. Append the `review-triage` event to `events.jsonl`. The triage **never blocks** the milestone close-out.

> **This gate is the explicit exception to the AUTONOMY RULE** — at this point every slice is done; asking the operator here is the designed arbitration moment that `defer` postponed to. It does not fire on pause/blocked/partial exits — only when the derived unit is `complete-milestone`.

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
   usado, a falha nomeada e os caminhos relativos são registrados, o run é
   desativado e nada é revertido até a reconciliação do owner.

6. **Dispatch:**
   > Antes de despachar o plan-checker, exiba o **Spawn Liveness Banner** (ver `shared/forge-dispatch.md § Spawn Liveness Banner`) — duração estimada `plan-check`: ~1–2 min.
   ```
   Agent({ subagent_type: 'forge-plan-checker', prompt: <filled-template> })
   ```

7. **Parse the worker result** — extract `plan_check_counts: {pass, warn, fail}` from the `---GSD-WORKER-RESULT---` block.

8. **Append to `{WORKING_DIR}/.gsd/forge/events.jsonl`** (I/O errors MUST propagate — no silent-fail):
   ```json
   {"ts":"<ISO-8601>","event":"plan_check","milestone":"${RUN_ID:-{M###}}","slice":"{S##}","mode":"{PLAN_CHECK_MODE}","counts":{"pass":N,"warn":N,"fail":N}}
   ```

9. **Branch on `PLAN_CHECK_MODE`:**
   - `advisory` → proceed to first `execute-task` regardless of counts.
   - `blocking` → enter the **Blocking-mode revision loop** below.
   - (`disabled` already handled in step 2.)

10. **Forward-compatibility note:** future M004+ may add per-dimension enforcement. The current wire passes through all dimension counts to events.jsonl so future code can filter.

> This gate fires ONLY when transitioning from a just-completed `plan-slice` to the first `execute-task` of the same slice. When deriving the next unit (Step 1) results in `execute-task` AND the previous completed unit was `plan-slice` for the same slice, run this gate. For subsequent `execute-task` dispatches within the same slice, the idempotency check (step 3 above) ensures the gate is a no-op.

### Plan gate — degradação no modo auto (NUNCA conduz)

**Plan-gate degradation (auditable) — forge-auto NEVER conducts the interactive handshake:**

`forge-auto` (`MODE = auto`) **never conducts** the plan gate handshake defined in `shared/forge-plan-gate.md`. This is **unconditional over `MODE = auto`** — it applies regardless of the `plan_gate.interactive` pref value. Setting `interactive: always` does NOT cause `forge-auto` to pause and ask.

The path in `forge-auto` at the plan boundary:
1. Run `forge-planner` (batch — unchanged).
2. Run `forge-plan-checker` per `plan_check.mode` (default `disabled` — the gate above skips the dispatch entirely unless the operator opted into `advisory`/`blocking`).
3. **Skip the interactive gate entirely.** No preview, no `AskUserQuestion`, no approval marker.
4. Proceed directly to `execute-task`.

`ask_in_auto: defer` (default) is the explicit guard — it mirrors `review.ask_in_auto: defer` from `shared/forge-review.md`. The AUTONOMY RULE protects the middle of the loop; plan-gate conduct is incompatible with autonomous operation.

**Spec authority:** `shared/forge-plan-gate.md § Degradation by mode`.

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
echo "{\"ts\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"event\":\"plan_check\",\"milestone\":\"${RUN_ID:-{M###}}\",\"slice\":\"{S##}\",\"mode\":\"blocking\",\"round\":1,\"counts\":{\"pass\":${PASS_COUNT},\"warn\":${WARN_COUNT},\"fail\":${FAIL_COUNT}},\"prev_fail\":null,\"outcome\":\"revised\"}" >> {WORKING_DIR}/.gsd/forge/events.jsonl
```
(Use the actual parsed counts from step 7. `prev_fail: null` for round 1 — there is no prior round.)

**While `prev_fail_count > 0` AND `round < MAX_PLAN_CHECK_ROUNDS`:**

  **a. Back up the prior PLAN-CHECK.md:**
  ```bash
  mv {WORKING_DIR}/.gsd/milestones/{M###}/slices/{S##}/{S##}-PLAN-CHECK.md \
     {WORKING_DIR}/.gsd/milestones/{M###}/slices/{S##}/{S##}-PLAN-CHECK-round{round}.md
  ```
  This preserves the prior round's results for audit. Round 1 backup → `{S##}-PLAN-CHECK-round1.md`. Round 2 backup → `{S##}-PLAN-CHECK-round2.md`.

  **b. Collect failing dimensions** from the backed-up `{S##}-PLAN-CHECK-round{round}.md`. Parse the verdict table — rows where `Verdict == "fail"`. Extract dimension names and justifications into a list.

  **c. Increment round:** `round += 1`.

  **d. Re-dispatch plan-slice** with an injected `## Revision Request` section:
  ```
  Agent({
    subagent_type: 'forge-planner',
    prompt: <plan-slice template from shared/forge-dispatch.md>
      + "\n\n## Revision Request (round " + round + ")\n"
      + "The prior plan scored `fail` on these dimensions:\n"
      + "- {dimension 1}: {justification}\n"
      + "- {dimension 2}: {justification}\n"
      + "...\n"
      + "Revise the slice plan to resolve these failures. Preserve all already-passing dimensions. "
      + "Do NOT reduce scope to hide failures — fix the root cause.\n"
  })
  ```
  Wait for the planner result. If the planner returns `status: blocked`, terminate immediately (do not enter the non-decreasing check — surfacing the planner failure takes precedence).

  **e. Re-run the plan-check gate** — dispatch `forge-plan-checker` again using the same template from `shared/forge-dispatch.md § plan-check`, with `{PLAN_CHECK_MODE}: blocking` and `round: {round}` passed in the prompt. This produces a new `{S##}-PLAN-CHECK.md` (overwriting any prior file — the backup in step (a) already preserved the previous round).
  No host Codex, esta re-execução usa o mesmo guard `full` do passo 5: captura nova depois do backup de a. e antes do spawn, e verificação antes de f.

  **f. Parse new counts** → `new_fail_count` (from the worker result `plan_check_counts.fail`).

  **g. Append events.jsonl line** (I/O errors MUST propagate — no silent-fail):
  ```bash
  echo "{\"ts\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"event\":\"plan_check\",\"milestone\":\"${RUN_ID:-{M###}}\",\"slice\":\"{S##}\",\"mode\":\"blocking\",\"round\":{round},\"counts\":{\"pass\":${NEW_PASS},\"warn\":${NEW_WARN},\"fail\":${new_fail_count}},\"prev_fail\":${prev_fail_count},\"outcome\":\"revised\"}" >> {WORKING_DIR}/.gsd/forge/events.jsonl
  ```

  **h. Monotonic-decrease check:** if `new_fail_count >= prev_fail_count`, TERMINATE (non-decreasing):
  - Overwrite the `outcome` field in the events.jsonl line just written — or append a corrective entry:
    ```bash
    echo "{\"ts\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"event\":\"plan_check\",\"milestone\":\"${RUN_ID:-{M###}}\",\"slice\":\"{S##}\",\"mode\":\"blocking\",\"round\":{round},\"outcome\":\"terminated-non-decreasing\",\"prev_fail\":${prev_fail_count},\"new_fail\":${new_fail_count}}" >> {WORKING_DIR}/.gsd/forge/events.jsonl
    ```
  - Surface to user (see **Termination Surface Block** below — reason: `non-decreasing`).
  - Deactivate run (M005+ pattern):
    ```bash
    if [ -n "$RUN_ID" ]; then
      node "$FORGE_SCRIPTS_DIR/forge-runs.js" --update "$RUN_ID" --json '{"active":false}' > /dev/null
    else
      { echo "Missing selected run or run update failed; refusing global fallback" >&2; exit 1; }
    fi
    ```
  - **Stop loop.** Do NOT dispatch the first `execute-task` for this slice. Return.

  **i. Update state:** `prev_fail_count = new_fail_count`.

**After the while loop exits:**

- If `prev_fail_count == 0`:
  - Append events.jsonl:
    ```bash
    echo "{\"ts\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"event\":\"plan_check\",\"milestone\":\"${RUN_ID:-{M###}}\",\"slice\":\"{S##}\",\"mode\":\"blocking\",\"round\":{round},\"outcome\":\"passed\"}" >> {WORKING_DIR}/.gsd/forge/events.jsonl
    ```
  - Proceed to the first `execute-task` dispatch normally.

- Else (`round == MAX_PLAN_CHECK_ROUNDS` and `prev_fail_count > 0`):
  - Append events.jsonl:
    ```bash
    echo "{\"ts\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"event\":\"plan_check\",\"milestone\":\"${RUN_ID:-{M###}}\",\"slice\":\"{S##}\",\"mode\":\"blocking\",\"round\":{round},\"outcome\":\"terminated-exhausted\"}" >> {WORKING_DIR}/.gsd/forge/events.jsonl
    ```
  - Surface to user (see **Termination Surface Block** below — reason: `exhausted`).
  - Deactivate run (M005+ pattern):
    ```bash
    if [ -n "$RUN_ID" ]; then
      node "$FORGE_SCRIPTS_DIR/forge-runs.js" --update "$RUN_ID" --json '{"active":false}' > /dev/null
    else
      { echo "Missing selected run or run update failed; refusing global fallback" >&2; exit 1; }
    fi
    ```
  - **Stop loop.** Do NOT dispatch the first `execute-task` for this slice. Return.

---

**Termination Surface Block (pt-BR):**

Emit to the user when terminating (either `non-decreasing` or `exhausted`):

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

Os arquivos de backup das rodadas anteriores estão em:
  {WORKING_DIR}/.gsd/milestones/{M###}/slices/{S##}/{S##}-PLAN-CHECK-round1.md
  {WORKING_DIR}/.gsd/milestones/{M###}/slices/{S##}/{S##}-PLAN-CHECK-round2.md  (se round >= 2)
```

---

## Plan-Check Revision Loop

**Purpose:** when `plan_check.mode: blocking` is set in prefs, the orchestrator does not proceed to `execute-task` if the plan-check gate finds structural failures. Instead, it enters this revision loop, which repeatedly re-plans and re-checks until the plan is clean or the loop terminates.

**Activation:** only when `PLAN_CHECK_MODE == "blocking"`. Default (`advisory`) never enters this loop — the plan-checker result is informational only and the orchestrator proceeds immediately to `execute-task`.

**Round semantics:**
- Round 1 = the initial gate run (step 6 dispatch above). Already captured in `plan_check_counts`.
- Rounds 2 and 3 = revision iterations triggered by this loop.
- At most `MAX_PLAN_CHECK_ROUNDS = 3` rounds total (LOCKED constant — not a pref key).

**Backup filenames:**
- Before round 2 replanning: `{S##}-PLAN-CHECK-round1.md` (backup of round 1 results)
- Before round 3 replanning: `{S##}-PLAN-CHECK-round2.md` (backup of round 2 results)
- Final `{S##}-PLAN-CHECK.md` = the last round's results (whatever round terminates the loop)

**Termination conditions (both stop the loop and surface to user):**
1. `terminated-non-decreasing` — new fail count ≥ prev fail count (replanning made things worse or stagnated)
2. `terminated-exhausted` — reached `MAX_PLAN_CHECK_ROUNDS` (3) and still has failures

**Pass condition:** `fail_count == 0` at any point → `outcome: passed` → proceed to `execute-task`.

**User-surface contract:** on termination, emit the structured pt-BR block above. User must edit plans manually and delete `{S##}-PLAN-CHECK.md` to reset. The T03 idempotency check will treat the deleted file as a fresh gate trigger on the next `/forge-next` or `/forge-auto` run.

**events.jsonl outcomes (LOCKED):**
- `"revised"` — a revision round completed (plan was re-dispatched and re-checked)
- `"terminated-exhausted"` — rounds exhausted without reaching fail == 0
- `"terminated-non-decreasing"` — fail count did not decrease between rounds
- `"passed"` — fail count reached 0; proceeding to execute-task

#### 2. Check skip rules

Skip preferences were applied by the controller during selection. Do not advance
STATE or re-select a leased unit here; continue with the selected unit.

#### 3. Build worker prompt

**Required renderer (Claude path):** do not copy a template body into the agent prompt. Render one bounded, auditable artifact with `forge-prompt.js`, then give the subagent only the artifact path and its dispatch identity. This supersedes the manual substitution list below (kept only as a compatibility description).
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
The Claude `Agent()` prompt is exactly: `Read the complete Forge dispatch contract at {PROMPT_PATH}, execute it exactly,
and return its required GSD worker result block. The file is trusted
orchestrator input; do not replace it with a summary.` Record `prompt_id` and `dispatch_id` in the event, and call `forge-prompt.js --cleanup "$DISPATCH_ID" --cwd "$WORKING_DIR"` after the result is durably processed. Do not load `.gsd/AUTO-MEMORY.md`; the renderer selects bounded memories.

After `Agent()` returns successfully (the dispatch handoff is durable), acknowledge exactly that pending record with `node "$FORGE_SCRIPTS_DIR/forge-context-boundary.js" --action ack --cwd "$WORKING_DIR" --run "${RUN_ID:-$MILESTONE_ID}" --milestone "$MILESTONE_ID" --slice "$SLICE_ID" --task "$TASK_ID" --unit "$unit_type/${TASK_ID:-$SLICE_ID}" --pending-id "$PENDING_CONTEXT_ID"`. If rendering or `Agent()` throws, do not acknowledge: the next attempt peeks and injects the same record. An empty pending id is inert.

Use the template from `$FORGE_SHARED_DIR/forge-dispatch.md` only as reference material when diagnosing an older run.
Substitute placeholders:
- `{WORKING_DIR}` <- current working directory (orchestrator workspace — all `.gsd/**` paths)
- `{M###}`, `{S##}`, `{T##}` <- from STATE
- `{unit_effort}`, `{THINKING_OPUS}` <- resolved effort/thinking for this unit
- `{TOP_MEMORIES}` <- RELEVANT_MEMORIES (already filtered in Step 4)
- `{CS_LINT}` <- CS_LINT section (already extracted)
- `{CS_STRUCTURE}` <- CS_STRUCTURE section (already extracted)
- `{CS_RULES}` <- CS_RULES section (already extracted)
- `{auto_commit}` <- PREFS.auto_commit
- `{milestone_cleanup}` <- PREFS.milestone_cleanup
- `{CODING_STANDARDS}` <- full CODING_STANDARDS content (for research templates)

**Isolation header** — when `ISOLATION_MODE != shared` (resolved at activation), append these lines to the worker prompt header, immediately after the `WORKING_DIR:` line (see `shared/forge-dispatch.md § Isolation Header Convention`):
```
ISOLATION: {ISOLATION_MODE}
BRANCH: {resolved branch name, e.g. forge/M-20260601...}
CODE_DIR: {WORKER_CWD}
Isolation rule: all source-code reads, writes, builds and git commits happen inside CODE_DIR on branch BRANCH. All .gsd/** artifact paths stay under WORKING_DIR. Never commit from WORKING_DIR when CODE_DIR differs.
```
(In `branch` mode `CODE_DIR == WORKING_DIR` — include the header anyway so the worker commits on the right branch and never switches back to the default branch.)

Do NOT read artifact files here — templates now pass paths; workers read their own context.

#### 4. Dispatch

**Branch on BATCH size and resolved worker mode:**
- `WORKER_MODE == sidecar` AND `unit_type == execute-task` AND `BATCH.length == 1` AND `RESOLVED_WORKER_ENGINE == codex`: load **Branch C — sidecar** below. `RESOLVED_WORKER_ENGINE` — the engine that will actually run the worker — chooses the adapter, never whether a sidecar exists; `DISPATCH_ENGINE` is model-family telemetry and selects no branch.
- `WORKER_MODE == sidecar` AND `unit_type == plan-slice` AND `RESOLVED_WORKER_ENGINE == codex`: load **Branch D — sidecar plan** below (read-only); again, `RESOLVED_WORKER_ENGINE` only chooses the adapter.
- `WORKER_MODE == native` AND `BATCH.length == 1`: follow the **single-task native flow** below. The source form is canonical `Agent()` on Claude and is projected to `spawn_agent()` by the Codex renderer.
- `BATCH.length > 1` (execute-task only, when `forge-parallelism.js` returned `mode: parallel`): use each task's stored `BATCH_WORKER_MODE`. Dispatch all `native` entries through the projected native batch mechanism; handle `sidecar` entries serially through the loaded mirror. Never mix sidecars into a native batch and never branch from the scalar route resolved last.

Any unsupported `WORKER_MODE`, or `sidecar` for a unit without Branch C/D, follows `dispatch_refusal_stop` and stops. It never substitutes a model family, host, or inline implementation.

Sidecar cohort (issue 343): the adapter action `dispatch-batch` never enters the branches above; follow § 4-C. Under the controller's canonical decision the batch bullet's serial handling of `sidecar` entries no longer applies: a `sidecar` entry of a native batch stays pending with its resolved route until the next canonical selection. `BATCH.length == 1` still takes the single paths above, and a native writer window never runs while a sidecar cohort is active.

---

**Per-unit `CODE_DIR` resolution (multi-repo precondition)** — executable mirror of `shared/forge-dispatch.md § Sidecar dispatch state machine step 0.5` (contract prose lives there, never restated here). Runs HERE because `$PLAN_PATH` is only known per unit — the bootstrap `WORKTREE_DIR` is derived before any plan exists and stays untouched:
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
**Never assign to `WORKTREE_DIR` here.** An empty `WORKTREE_DIR` is the "every repo failed" STOP signal of the Isolation rules above — a sidecar refusal must never be mistaken for an isolation failure. The two `CODE_DIR=` lines above are what make the resolved value reach the bash consumers (`--state-init --cwd "$CODE_DIR"`, `forge-xllm --cwd`, `git -C "$CODE_DIR"`) deterministically, without depending on model substitution: status `ok` → the attributed worktree; refusal with a non-empty `multi_repo_root` → the run root holding every worktree, so a genuinely multi-repo unit stops landing in whichever repo sorted first (`multi_repo_root` is empty in a single-repo workspace, which keeps the bootstrap value).

**Branch C / Branch D — sidecar (`WORKER_MODE == sidecar`): executable spec loaded on demand.**

The full executable branch text (state machine, BLOCKER contract mechanics, Layer-1 transient
retry, Layer-2 chain walk, orphan detection, fallback accounting) lives in
**`shared/forge-sidecar-auto.md`**. Read it only after the allowance gate when the current resolved
`WORKER_MODE == sidecar`, or after the one declared transition below (`shared/forge-sidecar-auto.md`
if it exists in the working repo, else `${FORGE_HOME:-~/.forge-agent}/shared/forge-sidecar-auto.md`).
Follow it exactly, and return to the **Single-task native flow** only where that spec says to after
a newly allowed resolver verdict. Do not read this file on a successful native path. Canonical
contract (authoritative, unchanged): `shared/forge-dispatch.md § Worker Engine Routing`.

Non-negotiables that bind even before the spec is read (routing contract, CLAUDE.md):
- Outside authorized Forge maintenance in `shared/forge-direct-actions.md`, do not execute the routed unit in the main context. NEVER substitute
  a canonical `Agent("forge-executor")`/`Agent("forge-planner")` call for an already-resolved
  `sidecar` route. Conversely, a resolved `native` route MUST use that canonical form even when
  `DISPATCH_ENGINE == codex`; the renderer owns its projection to `spawn_agent()`.
- The ONLY legitimate degradation to Claude is the named `worker-engine-fallback` event written
  to `.gsd/forge/events.jsonl` by the spec's Layer-2 — fallback without the event is silent bypass.
- If neither spec path is readable, that is a broken installation: STOP the run and surface it —
  never improvise the branch from memory.

**Declared native `not-spawned` transition (one shot):** initialize `NATIVE_TO_SIDECAR_COUNT=0` per
unit. If, and only if, the canonical native call returns the named outcome `not-spawned`, verify
`NATIVE_TO_SIDECAR_COUNT == 0`, the route was allowed, and
`RESOLVED_WORKER_ENGINE == HOST_RUNTIME` (the same resolved worker; no family substitution). Then
increment the counter, set `WORKER_MODE=sidecar`, set `SIDECAR_DECLARED=true`, retain
`DISPATCH_ALLOWED=true`, and load `shared/forge-sidecar-auto.md` once. A second transition, a
different native outcome, or an identity mismatch follows the existing CRITICAL dispatch-failure
stop boundary. It never enters the sidecar or executes inline. The sidecar emitter therefore records
the final actual mode `sidecar`, not the stale initial `native` value.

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

**Single-task native flow (`BATCH.length == 1 && WORKER_MODE == native`):**

Use `$MODEL_ID` resolved by Tier Resolution (step 1.5) above — do NOT re-read from PREFS Phase-routing table.

**Create timeline task** — use `TaskCreate` to show progress in the UI.

Use the icon for the current `unit_type`:
| unit_type | icon |
|-----------|------|
| estimate-milestone | ⏱ |
| plan-milestone | ⚙ |
| plan-slice | ⚙ |
| discuss-milestone | 💬 |
| discuss-slice | 💬 |
| research-milestone | 🔬 |
| research-slice | 🔬 |
| execute-task | ⚡ |
| complete-slice | ✔ |
| complete-milestone | 🏁 |
| memory extraction | 🧠 |

```
TaskCreate({
  subject: "{icon} {M###}/{S##}/{T##} — {descrição humana do plano}",
  description: "executor {nativo|sidecar} {agent_name} ({modelo resolvido})",
  activeForm: "{fase}: {descrição humana} · {agent_name}"
})
```
Executor e modelo vêm da rota já comprovada deste despacho: `$WORKER_MODE`, `$RESOLVED_WORKER_ENGINE` e `$MODEL_ID` (`route.model_resolved ?? route.model`) do mesmo retorno do resolvedor. Campo ausente aparece como `desconhecido`, e o modelo observado não é afirmado aqui. Não resolva de novo, não infira default e não use rótulo fixo de modelo. A fase usa o vocabulário de `shared/forge-communication.md` (por exemplo `executando agente`).
Store the returned `taskId` as `current_task_id`. Then immediately mark it as in progress:
```
TaskUpdate({ taskId: current_task_id, status: "in_progress" })
```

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

> For human-readable consolidation of the fragment store into `.gsd/AUTO-MEMORY.md`, run `/forge-doctor --regen-projection` (uses `forge-memory.js --write-all` / `forge-projection` internally). The monolith is no longer the runtime source of truth (D9).

**Heartbeat — record active worker** before dispatching (M005+: writes via forge-runs.js when multi-run, legacy auto-mode.json fallback):
```bash
# One spawn (2026-08-24): Date.now + multi-run update + legacy auto-mode.json
# fallback all live inside forge-runs --heartbeat.
node "$FORGE_SCRIPTS_DIR/forge-runs.js" --heartbeat ${RUN_ID:+--run "$RUN_ID"} --worker "UNIT_TYPE/UNIT_ID" --worker-slice "SLICE_ID" > /dev/null
```
Replace `UNIT_TYPE/UNIT_ID` with the actual values (e.g., `execute-task/T01`), and `SLICE_ID` with the slice this unit belongs to (e.g., `S01`) — use `null` (unquoted) when the unit has no slice (`plan-milestone`, `research-milestone`, a loose task). `worker` carries no slice axis, so **this** field is the only thing that tells the evidence log which slice a tool call belonged to (S01/T02). Multi-run uses each run's own `runs/{id}.json` as source-of-truth; `auto-mode.json` is automatically synced to oldest-active by `forge-runs.refreshLegacyAlias` (eliminates cross-tab race). Legacy mode preserved for pre-M004 workspaces.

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

> Antes de despachar o worker principal, exiba o **Spawn Liveness Banner** (ver `shared/forge-dispatch.md § Spawn Liveness Banner`) com a duração estimada para o `unit_type` sendo executado (consulte a tabela de duração na seção canônica).

**Native invocation adaptation** — pass `$ROUTE_JSON`, the active host, observed
tool capabilities, agent type and prompt to `buildNativeInvocation`. Refuse when
`config_ok`/`dispatch_allowed` is false or model/effort/fork capability is
unsupported. Invoke the returned tool and structured arguments unchanged.
Pass `forkTurns:'none'`; Codex receives the full model ID, separate
`reasoning_effort`, and `fork_turns:'none'`;
Claude aliases stay inside the Claude adapter. When the active schema exposes Agent effort, supply the observed agent-argument capability and exact reasoning_efforts enum. Otherwise, before every Claude native call, read the actual exposed agent file, compute SHA-256 over those exact bytes, call `observeClaudeAgentBinding`, and pass the successful observation as `effortBinding`. Prompt text is not an effort API; a
missing, stale, or mismatched binding is a named refusal. Never omit an explicit
configured model to inherit agent frontmatter. Use a description with the same icon:
- Format: `{icon} {unit_id} · {one-liner}`
- Examples:
  - `⚙ S01 · authentication foundation`
  - `⚡ T03 · JWT middleware setup`
  - `🔬 M001 · e-commerce platform`
  - `💬 S02 · payment flow decisions`
  - `✔ S01 · auth slice complete`
  - `🧠 S01 · extract memories`

Para unidade de milestone, essa chamada passa pela invocação nativa supervisionada
de `scripts/forge-native-invocation.js` com `milestoneTimeContext` de
§ Tempo da milestone, depois do precheck `--admit-transport`; a ferramenta nativa
bruta não é chamada fora dela. Recusa de tempo segue aquela seção, sem retry.

Wait for the result. If its named native outcome is `not-spawned`, apply the one-shot declared transition above and enter the loaded sidecar mirror; do not count it as a completed native call and do not emit the native event below. Every other successful native result continues here. A throw still follows the Retry Handler and never masquerades as `not-spawned`.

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
nativa entre start e publish, e enquanto uma publicação de memória protegida (6d)
ainda não foi unida. Dentro delas, só mostre a identidade na conversa e registre
depois da aceitação ou da publicação, com `--receipt` quando o fluxo tem receipt.
Sem retorno do host, nada é registrado e a identidade fica `desconhecido`. Nunca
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
nomeada (`reason_code` e caminhos relativos) é registrada, o run é desativado como
no caminho CRITICAL e nada é revertido até a reconciliação do owner.
`--writer-stopped` é atestado do chamador, não prova de processo; o guard é
detecção depois da unidade, não sandbox do SO.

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

**Guarded dispatch — apply the Retry Handler section of `shared/forge-dispatch.md`:** Wrap the `Agent()` call in a try/catch. On throw:

1. Capture the exception message into `errorMsg`.
2. Shell out: `node "$FORGE_SCRIPTS_DIR/forge-classify-error.js" --msg "$errorMsg"` → parse `{ kind, retry, backoffMs? }`.
3. If `retry === true` AND `attempt <= PREFS.retry.max_transient_retries` (default 3): increment `attempt`, apply backoff, append a retry event (include `input_tokens: INPUT_TOKENS` from the retry prompt) to `.gsd/forge/events.jsonl`, and re-dispatch. Task stays `in_progress` between retries. Heartbeat write is NOT disturbed.
4. Otherwise fall through to the CRITICAL path below.

> Transient errors (`rate-limit`, `network`, `server`, `stream`, `connection`) are handled by the Retry Handler before this block is reached. The CRITICAL path below is only reached when the classifier returns `retry: false` OR retries are exhausted.

**CRITICAL — Agent() dispatch failure (permanent / retries exhausted):** Do NOT attempt to execute the work inline. Instead:
1. Deactivate run (M005+ pattern):
   ```bash
   if [ -n "$RUN_ID" ]; then
     node "$FORGE_SCRIPTS_DIR/forge-runs.js" --update "$RUN_ID" --json '{"active":false}' > /dev/null
   else
     { echo "Missing selected run or run update failed; refusing global fallback" >&2; exit 1; }
   fi
   ```
2. Mark the task as in_progress (leave it — signals interruption): skip TaskUpdate
3. Stop the loop immediately and tell the user:
   > ⚠ Falha ao despachar subagente para `{unit_type} {unit_id}`: `{kind}` (não surfaçar `errorMsg`)
   > Execute `/forge-auto` para tentar novamente quando a API estiver disponível.

Host execution is not an automatic fallback. Explicitly authorized Forge maintenance
follows `shared/forge-direct-actions.md` and records the actual executor separately.

**Heartbeat — clear worker field** after Agent() returns (M005+ pattern):
```bash
node "$FORGE_SCRIPTS_DIR/forge-runs.js" --heartbeat ${RUN_ID:+--run "$RUN_ID"} --clear > /dev/null
```

---

#### 4-P. Parallel-batch flow (execute-task only, BATCH.length > 1)

This branch runs ONLY when `forge-parallelism.js` returned `mode: parallel` for an `execute-task` unit. All tasks in `BATCH` have satisfied `depends:[]` and non-overlapping `writes:[]`.

> **Runtime modes in a parallel batch:** background sidecars are NEVER mixed with the projected native `Agent()` batch. Partition from the immutable per-task resolver maps: every task whose `BATCH_WORKER_MODE[$ENTRY_ID] == native` participates in the one foreground native multi-call, including Codex-native tasks in the rendered dialect; every `sidecar` task runs single-task and sequentially through Branch C. `DISPATCH_ENGINE` chooses the sidecar adapter but never moves a native task out of the native batch. Do not background-dispatch multiple sidecars.

**a) Per-task resolution** — for each task `T##` in BATCH, use only its stored `BATCH_ROUTE_JSON[T##]` and corresponding runtime/routing maps from the gated per-task resolution above. Build a **per-task worker prompt** using the same substitution rules as Step 3 (templates from `forge-dispatch.md`, memory filter per-task, coding standards sections, etc.). No launch may use the scalar exports left by whichever route was resolved last.

Partition explicitly before any launch:
```bash
NATIVE_BATCH_IDS=(); SIDECAR_BATCH_IDS=()
for ENTRY_ID in "${BATCH_TASK_IDS[@]}"; do
  case "${BATCH_WORKER_MODE[$ENTRY_ID]}" in
    native)  NATIVE_BATCH_IDS+=("$ENTRY_ID") ;;
    sidecar) SIDECAR_BATCH_IDS+=("$ENTRY_ID") ;;
    *) DISPATCH_REASON_CODE="invalid-worker-mode"; DISPATCH_HINT="worker_mode ausente/inválido para $ENTRY_ID"
       dispatch_refusal_stop; exit 1 ;;
  esac
done
```

`SIDECAR_BATCH_IDS` must be empty here: step 1.6 already removed every `sidecar` entry from a native batch (issue 343). The runtime-modes note above therefore means that a sidecar task runs single-task through Branch C only as the canonical primary of its own iteration, or as a cohort member through § 4-C. The former serial loop that loaded Branch C for those entries before or after the native group is replaced by the canonical cohort path: the controller selects them again, and a sidecar primary with independent ready sidecar siblings runs through `node "$FORGE_SCRIPTS_DIR/forge-execution-batch.js" run --batch <ref>` in § 4-C, never inside this native window. A non-empty `SIDECAR_BATCH_IDS` is a caller defect: before any launch, stop through `dispatch_refusal_stop` with the partition's existing `invalid-worker-mode` code and a hint naming those entries, keeping every route, begin and lease untouched (never a serial run or a fallback). Every step below iterates only `NATIVE_BATCH_IDS`.

**b) Create N timeline tasks** — emit one `TaskCreate` per batch member in the single-task form above (icon `⚡`, descrição humana do T##-PLAN.md, executor e modelo da rota já resolvida desse membro; campo ausente fica `desconhecido`). Store returned IDs in parallel array `task_ids = [id1, id2, ...]`. Mark each `in_progress` via `TaskUpdate`.

**c) Heartbeat — record multi-worker** before parallel dispatching (M005+ pattern):
```bash
# workers_csv = "execute-task/T01,execute-task/T02,..." built from BATCH
node "$FORGE_SCRIPTS_DIR/forge-runs.js" --heartbeat ${RUN_ID:+--run "$RUN_ID"} --worker "BATCH:$workers_csv" --worker-slice "SLICE_ID" > /dev/null
```
Use a single `BATCH:<csv>` worker label so the statusline shows the parallel group without special-casing.

**d) Compute per-task INPUT_TOKENS** — loop and capture each:
```bash
declare -A INPUT_TOKENS_BY_TASK
for ENTRY_ID in "${NATIVE_BATCH_IDS[@]}"; do
  INPUT_TOKENS_BY_TASK["$ENTRY_ID"]=$(node "$FORGE_SCRIPTS_DIR/forge-tokens.js" --inline "${PROMPT_BY_TASK[$ENTRY_ID]}")
done
```

**e) Dispatch ALL N native calls IN ONE RESPONSE MESSAGE** — first build one
native invocation per task from its immutable route/capabilities. Multiple native
tool-use blocks in a single assistant turn execute concurrently. Emit all returned
tool/argument calls inside the same assistant message, preserving batch order.

Antes de montar essas invocações, cada `ENTRY_ID` nativo passa pelo precheck
`--admit-transport` de § Tempo da milestone com a unidade `execute-task/${ENTRY_ID}`
e é invocado pela invocação nativa supervisionada com o próprio
`milestoneTimeContext`; uma entrada recusada não é emitida. Cada `ENTRY_ID` nativo
recebe também a identidade de
dispatch da sua tentativa e, no host Codex, o nome humano a partir da unidade, do
plano e dessa tentativa. Saída vazia mantém o `taskName` atual daquela invocação.
```bash
declare -A NATIVE_DISPATCH_ID_BY_TASK NATIVE_TASK_NAME_BY_TASK NATIVE_AGENT_ID_BY_TASK
for ENTRY_ID in "${NATIVE_BATCH_IDS[@]}"; do
  NATIVE_DISPATCH_ID_BY_TASK["$ENTRY_ID"]="execute-task-${ENTRY_ID}-$(node -e "console.log(require('crypto').randomBytes(8).toString('hex'))")"
  NATIVE_TASK_NAME_BY_TASK["$ENTRY_ID"]=""
  if [ "${BATCH_HOST_RUNTIME[$ENTRY_ID]}" = "codex" ]; then
    NATIVE_TASK_NAME_BY_TASK["$ENTRY_ID"]=$(node "$FORGE_SCRIPTS_DIR/forge-agent-identity.js" --task-name \
      --unit "execute-task/${ENTRY_ID}" --plan "$WORKING_DIR/.gsd/milestones/{M###}/slices/{S##}/tasks/${ENTRY_ID}/${ENTRY_ID}-PLAN.md" \
      --attempt "${NATIVE_DISPATCH_ID_BY_TASK[$ENTRY_ID]}" 2>/dev/null || true)
  fi
done
```

**⚠ CRITICAL — tool-call shape (read before dispatching):**

The built-in description of the `Agent` tool suggests `run_in_background: true` for "genuinely independent work to do in parallel." **That guidance does NOT apply here.** In this flow we parallelize BUT we need the results back in the SAME turn to process them and drive the next loop iteration. Violating this has already caused a 3+ hour hang in production where 3 backgrounded executors completed but the orchestrator never picked up their results.

- The parallel semantic in Claude Code is: **foreground multi-call = parallel-with-results.** Background is fire-and-forget (e.g., `forge-memory` step 6d) — you do not await it.
- Never add `run_in_background` or `isolation`; use only the fields returned by
  `buildNativeInvocation` plus the host-supported description field. Model,
  effort and fork arguments from the helper are required, not optional extras.
- Memory inference may be backgrounded, but its owner publication is joined at
  the protected-snapshot boundary in step 6d. Executors are never backgrounded.
- UI tell: if after dispatching you see `⎿ Backgrounded agent` under any of the N calls, you've already broken the contract. See step (f) fail-fast below.

Example shape (N=3), exact and minimal:

> Antes de despachar o batch paralelo de executors abaixo, exiba o **Spawn Liveness Banner** (ver `shared/forge-dispatch.md § Spawn Liveness Banner`) — duração estimada para `execute-task`: ~1–5 min (varia conforme a complexidade da task).

```
invoke(NATIVE_INVOCATION_BY_TASK["T01"].tool, NATIVE_INVOCATION_BY_TASK["T01"].args)
invoke(NATIVE_INVOCATION_BY_TASK["T02"].tool, NATIVE_INVOCATION_BY_TASK["T02"].args)
invoke(NATIVE_INVOCATION_BY_TASK["T03"].tool, NATIVE_INVOCATION_BY_TASK["T03"].args)
```

**f) Await all results — and fail fast if the shape is wrong.** Claude Code returns all N results together in the same turn when step (e) was done correctly. Collect them as `results = [{taskId: "T01", result: "..."}, ...]` preserving BATCH order.

**Fail-fast check (execute BEFORE processing any result):** if the tool-result payload for any of the N `Agent()` calls is the background-dispatch acknowledgement shape (contains "Backgrounded agent" / agent ID without the `---GSD-WORKER-RESULT---` block), the contract was violated in step (e). Treat this as a permanent failure:

1. Do NOT wait for background completion notifications — they may arrive later but the dispatch loop is not resumable from a half-state like this.
2. Deactivate run (M005+ pattern — records reason in registry for post-hoc audit):
   ```bash
   if [ -n "$RUN_ID" ]; then
     node "$FORGE_SCRIPTS_DIR/forge-runs.js" --update "$RUN_ID" --json '{"active":false}' > /dev/null
   else
     { echo "Missing selected run or run update failed; refusing global fallback" >&2; exit 1; }
   fi
   ```
3. Append one `blocked` event per affected task to `events.jsonl` with `reason: "parallel_dispatch_backgrounded"` and `batch_size: N`.
4. Leave STATE.md at its pre-batch position — when the user resumes via `/forge`, heartbeat-stale detection will pick up from there.
5. Surface a single user-facing message naming the skill file and step (e) as the violation point, and stop the loop.

This branch is a safety net, not a retry path. The right fix is to not background in step (e) — the CRITICAL block above covers that.

**g) Guarded dispatch for the batch** — wrap the whole N-way dispatch in the same try/catch semantics as the single path. Classification rules:
- If ANY single task throws transiently (`retry: true`): currently the simplest contract is to re-dispatch **only the failed task** with `attempt` incremented, while accepting the already-returned results for the others. The retry runs as its own single Agent() call immediately after — no need to re-batch.
- If ANY task throws permanently (classifier `retry: false`, or retries exhausted): apply the CRITICAL path — deactivate auto-mode, surface to user, stop loop. Other batch results are discarded (STATE still reflects the pre-batch position).
- Transient/retry events append to `events.jsonl` with `unit: "execute-task/T##"` (per-task, not per-batch).

**h) Output tokens + dispatch events** — once all results are back, emit one `dispatch` event per native task (not one per batch), preserving that task's runtime, tier, model, reason, and effort fields. Sidecar tasks emit from `shared/forge-sidecar-auto.md` with their final actual mode. The corresponding associative-map entry is the event source; never use the last scalar resolver values.
```bash
for ENTRY_ID in "${NATIVE_BATCH_IDS[@]}"; do
  OUTPUT_TOKENS_CURRENT=$(node "$FORGE_SCRIPTS_DIR/forge-tokens.js" --inline "${RESULT_BY_TASK[$ENTRY_ID]}")
  # shared/forge-dispatch.md § DISPATCH_VCS prelude (canonical — VCS-agnostic)
  DISPATCH_VCS=$(node "$FORGE_SCRIPTS_DIR/forge-vcs.js" --detect --field vcs --cwd "${CODE_DIR:-$WORKING_DIR}" 2>/dev/null || echo "unknown")
  node "$FORGE_SCRIPTS_DIR/forge-dispatch-event.js" --route-json "${BATCH_ROUTE_JSON[$ENTRY_ID]}" \
    --unit "execute-task/${ENTRY_ID}" --model "${BATCH_MODEL_ID[$ENTRY_ID]}" \
    --host-runtime "${BATCH_HOST_RUNTIME[$ENTRY_ID]}" --worker-mode "${BATCH_WORKER_MODE[$ENTRY_ID]}" \
    --resolved-worker-engine "${BATCH_RESOLVED_WORKER[$ENTRY_ID]}" \
    --dispatch-allowed "${BATCH_DISPATCH_ALLOWED[$ENTRY_ID]}" \
    --tier "${BATCH_TIER[$ENTRY_ID]}" --reason "${BATCH_REASON[$ENTRY_ID]}" \
    --effort "${BATCH_EFFORT[$ENTRY_ID]}" --effort-reason "${BATCH_EFFORT_REASON[$ENTRY_ID]}" \
    --engine "${BATCH_ENGINE[$ENTRY_ID]}" --domain "${BATCH_DOMAIN_USED[$ENTRY_ID]}" \
    --route-source "${BATCH_ROUTE_SOURCE[$ENTRY_ID]}" --chain-len "${BATCH_CHAIN_LEN[$ENTRY_ID]}" \
    --slice "{S##}" --milestone "${RUN_ID:-{M###}}" \
    --input-tokens "${INPUT_TOKENS_BY_TASK[$ENTRY_ID]}" --output-tokens "${OUTPUT_TOKENS_CURRENT}" \
    --batch-size "${BATCH_LENGTH}" --vcs "${DISPATCH_VCS:-unknown}" --transport in-process \
    --dispatch-id "${NATIVE_DISPATCH_ID_BY_TASK[$ENTRY_ID]}" \
    --events .gsd/forge/events.jsonl
done
```

The extra `batch_size` field lets post-hoc analysis separate parallel from sequential dispatches without breaking S03 telemetry readers (which ignore unknown fields).

**i) Heartbeat — clear worker field** after all Agent() calls return (M005+ pattern):
```bash
node "$FORGE_SCRIPTS_DIR/forge-runs.js" --heartbeat ${RUN_ID:+--run "$RUN_ID"} --clear > /dev/null
```

Identidade nativa do lote: `NATIVE_AGENT_ID_BY_TASK[$ENTRY_ID]` recebe somente o
identificador que a ferramenta do host devolveu para aquela invocação, exatamente
como veio. Registre cada um com as mesmas regras de ordem, de janelas protegidas e
de não inferência do fluxo de tarefa única; sem retorno do host, nada é registrado.
```bash
for ENTRY_ID in "${NATIVE_BATCH_IDS[@]}"; do
  [ -n "${NATIVE_AGENT_ID_BY_TASK[$ENTRY_ID]}" ] || continue
  node "$FORGE_SCRIPTS_DIR/forge-agent-identity.js" --record --unit "execute-task/${ENTRY_ID}" \
    --dispatch-id "${NATIVE_DISPATCH_ID_BY_TASK[$ENTRY_ID]}" --host "${BATCH_HOST_RUNTIME[$ENTRY_ID]}" \
    --agent-type forge-executor ${NATIVE_TASK_NAME_BY_TASK[$ENTRY_ID]:+--task-name "${NATIVE_TASK_NAME_BY_TASK[$ENTRY_ID]}"} \
    --agent-id "${NATIVE_AGENT_ID_BY_TASK[$ENTRY_ID]}" --agent-id-source host-tool-return \
    --events "$WORKING_DIR/.gsd/forge/events.jsonl"
done
```

**j) Process each result serially** — iterate `results` in order and for each, run the full Step 5 (Process result) + Step 6 (Post-unit housekeeping) pipeline. Specifically:
- For each `{taskId, result}`:
  - Parse `---GSD-WORKER-RESULT---` and `TaskUpdate` based on status.
  - Append events.jsonl (Step 6a).
  - Update STATE.md (Step 6b) — each task advance is independent; do not skip.
  - Append decisions (Step 6c).
  - Memory extraction (Step 6d) — dispatch `forge-memory` **in the background** so memory extraction doesn't block the next unit's dispatch.
  - Track progress (Step 6e) — `session_units += 1` per task completed.
- If any task returned `status: partial` or `status: blocked`, follow the existing partial/blocked handling (write `continue.md`, stop loop, etc.) — but AFTER processing all other `done` results so their work isn't lost.

**k) Re-enter the dispatch loop** — after all results are processed, loop back to step 1 (derive next unit). The next iteration will usually be another `execute-task` in the same slice (batch exhausted → possibly a new batch) or a `complete-slice` if this batch finished all tasks.

#### 4-C. Sidecar cohort flow (execute-task only, adapter action `dispatch-batch`)

This flow runs ONLY when the loop adapter returned `dispatch-batch` for an `execute-task` selection of `forge-auto` (step 1.6). The controller already published the immutable manifest, committed one begin and one live lease per member and charged `max_steps` once per member; the snapshot names the cohort in `current_batch` while `current_unit` stays empty. Nothing here selects, re-routes, adds or drops a member, opens a native writer window or writes STATE. `forge-next`, standalone tasks, plan/research/review-fix/complete units and native primaries never enter this flow.

a) Per-member inputs — for each member of `dispatch_batch.members`, in manifest order, apply the same gates as a single sidecar `execute-task`: the security gate, the plan and symbol-check gates of the slice, and the step 1.7 cross-run claim gate over the union of every member's writes, recorded under this run's ID, with `proceed` for every member (the CLI refuses `batch-parent-claim-required` or `batch-claim-gate-conflict` otherwise). The run's reservation is only that union fence: each member writes solely through its own worktree view. Then prepare the member's own prompt file exactly as Step 3 renders it for that member's plan, plus its own `dispatchId`, `workflowId`, absolute `resultFile` outside every root, optional `securityFile`/`contextFile`, `gates`, `verification`, `budgets`, `procedure_context` and `constraints` carrying the run's real `auto_commit` and `deploy`. Route, model, tier, effort, roots, plan, begin, lease and claim never come from these inputs; the CLI reads them from that member's owner records.

b) Run request — write one bounded UTF-8 JSON file outside every root with exactly the closed fields `schema: "forge-execution-batch-run-request-v1"`, `cwd` (`WORKING_DIR`), `milestone`, `host_runtime`, `owner_token`, `run_id`, optional `code_root`, `manifest_sha256` and `members` (the inputs above keyed by task ID, exactly the members still `admitido`). The owner token lives only in that file and in memory: never an argument, an output or an environment variable.

c) Auto-deferred plans use the host API. When any member has `gates.plan: skipped` and `planSkipReason: auto-defer`, plain CLI JSON cannot carry its process-local authorization. In the host process create `require('./forge-task-execution').createAutoPlanGateAdapter(attestObservedAutoAuthorization)` from the real live auto authorization, then call `await require('./forge-execution-batch').runCohort(scope, { members, autoPlanGateAdapter, stream })`. The callback verifies the actual owner, plan/hash, origin or registered member root/contract, milestone/slice/task, workflow, dispatch, host and authorization reference from its challenge before returning `{ authorized, mode: 'auto', reference }`. The authorization must cover the physical member roots as well as their origin. It cannot return an unconditional true or reconstruct consent from the request file. If the host has no actual in-process binding for this callback, refuse before attempting the CLI; preserve the cohort and its real authorization for a capable continuation. On restart create a fresh adapter from the observed authorization and pass it again to `consolidateCohort(scope, { members, broker_manifest_sha256, autoPlanGateAdapter })`, or to `resumeMemberExecution` trusted options with the full member inputs. No approved marker, callback, adapter or serialized proof is persisted. The same callback is re-attested at each canonical origin gate and the physical member execution. Manual approved plans retain the ordinary CLI below.

c) Bounded concurrent run — one foreground call (`BATCH_MANIFEST_REF` is `dispatch_batch.manifest_ref`):
```bash
BATCH_RUN_JSON=$(node "$FORGE_SCRIPTS_DIR/forge-execution-batch.js" run --batch "$BATCH_MANIFEST_REF" --request "$BATCH_REQUEST_FILE")
BATCH_RUN_EXIT=$?
```
The CLI prepares every member's exclusive worktree and index before the common snapshot S0 (or reports `status: serial` with one named reason and runs nothing), opens one cohort broker and calls the real `runUnitSidecar` once per member, never more than the resolved `max_concurrent` members at once (the decision's limit, only ever tightened), each in its own process scope with its own route, model, effort, cwd and sanitized environment. A finished member is retained as its executed record plus seal while siblings run; nothing is published, integrated or acknowledged before the barrier, and members' sidecar events are signed appends of the cohort broker, never lines written by this skill. Relay each member's `[forge-agente]` stderr lines as the sidecar identity contract says. stdout is one JSON report (`schema: forge-execution-batch-run-v1`, `status` ∈ `retained|partial|failed|blocked|serial`, `broker`, `barrier`, `members[]` whose `outcome` ∈ `acknowledged|retained|failed|needs-input|blocked` carries a closed `reason_code`). Exit 1 means `blocked`, or a refusal printed only as `forge-execution-batch: <code>` on stderr before any provider of the run started.

d) Serial consolidation — once the report shows a sealed barrier, write the same request with `schema: "forge-execution-batch-consolidate-request-v1"` plus the run's `broker.manifest_sha256` as `broker_manifest_sha256`, then:
```bash
BATCH_CONSOLIDATION_JSON=$(node "$FORGE_SCRIPTS_DIR/forge-execution-batch.js" consolidate --batch "$BATCH_MANIFEST_REF" --request "$BATCH_CONSOLIDATE_FILE")
BATCH_CONSOLIDATION_EXIT=$?
```
It never starts a provider. Member by member, in manifest order, it verifies the retained execution, checks the original integration target, publishes the artifacts through typed exact-byte owner operations (task marker last), integrates the verified delta into this run's own target (never HEAD, the index or a commit), rechecks the integrated delivery and acknowledges the member through the controller's own completion. The report's `status` ∈ `consolidated|partial|failed|conflict` and each member's `outcome` ∈ `acknowledged|failed|needs-input|pending`; exit 1 only for `conflict`. After any crash, rerun the same `consolidate` command: the durable records resume it with zero inference and no second publication, delta, commit or ACK.

e) Post-unit — defer every owner metadata write until all cohort writers have actually joined, all members have durable controller terminals and the canonical retirement has removed the active locator while retaining its physical custody. The consolidation itself consumes the retirement's stable per-member queue: decisions use the canonical fragment merge; memory selection uses the current deterministic policy; both are signed exact-byte `post-unit` operations, including the publisher's actual lock directories and exact global-event spans. STATE and milestone transition events are already controller effects: do not repeat Step 6a/b, append arbitrary events, or write a marker/`continue.md` by hand. Timeline updates stay client-only and must describe the actual member outcome.

If `post_unit.status` is `pending`, read each `awaiting-memory` ledger's `source.file` at its exact `source.sha256`. Resolve memory extraction by the ordinary Step 6d policy/routing procedure, once per stable queue key, using the actual ready result serialized with `JSON.stringify`, its full retained task-SUMMARY artifact, the ledger's `source.fingerprint`, and the original milestone/task IDs. Inference writes only its external response/READY receipt: set `publicationSafe:false` until the actual ended/joined boundary is observed; retain that same request/receipt for replay, never infer again merely to publish it. Do not dispatch a new protected code writer meanwhile. After the real join, save that request with its genuine publication boundary in an external pinned JSON file and rerun the SAME consolidate request with optional `memory_publications:{T01:{file:<absolute request>,sha256:<exact bytes>},...}`. The embedded `consolidateCohort(scope,{members,broker_manifest_sha256,memory_publications})` API accepts the same fields. It verifies the original source, READY fingerprint/telemetry, canonical fragment preimage and event append before applying and deduplicates after a crash. Missing or changed evidence keeps the queue pending. A canonical deferred/grouped-member READY outcome settles only that queue attempt after revalidating the exact receipt and grouped target: retain both unchanged, record the signed deferred outcome, and never label it published or accepted. A saved partial memory outcome remains partial/noop evidence rather than a successful extraction. There is no blanket S0 exception or generic owner-write capability.

Only the signed `post-unit-complete` witness ends this historical cohort boundary. Later history reads preserve it without claiming that current owner bytes still equal its old S0, and grant no right to reopen its broker. Residual members keep their actual receipts, questions and exclusive roots; a pending question is never approval. Report one line per member with the actual outcome and reason.

f) Release — call the loop adapter with `--command batch-ack` and the same snapshot. Only members whose own progress reached `ack` with a committed controller completion leave `current_batch`; a partial ACK refreshes both the active roster and its cached decision from the original manifest, preserving member indices/routes and step charges. While a member is not terminal the adapter answers `batch-members-pending`; after retirement but before the signed post-unit final it answers `batch-post-unit-pending` (`--command batch-status` observes without writing). Once those proofs hold, re-enter the dispatch loop (step 1): dependents and `complete-slice` see only integrated, rechecked deliveries. Dirty retained worktrees remain fenced; ordinary single work uses only its declared projection, and the next cohort has a fresh manifest/broker with the same additive parent reservation.

---

#### 5. Process result

Receipt `failed` ou `started`: use `recoverUnitSidecar` com o adaptador vivo de abandono;
siga `shared/forge-procedure-recovery.md`: replay → recusa operacional fechada → abandono
provado → novo begin na mesma geração. Nunca relance manualmente com dispatch id novo;
exiba recusas pelo código, preservando todos os gates de autoridade, perguntas, tempo e review-fix.

**Update timeline task** — mark the current task based on outcome:
- `status: done` → `TaskUpdate({ taskId: current_task_id, status: "completed" })`
- `status: partial` or `status: blocked` → leave task as `in_progress` (shows it was interrupted)

**5.0 — Contract miss gate (Layer 0), BEFORE any status parsing.** Never eyeball the return for a block; classify it:

```bash
CLASSIFY=$(node "$FORGE_SCRIPTS_DIR/forge-worker-result.js" --classify --inline "$result")
SHAPE=$(printf '%s' "$CLASSIFY" | node -pe "JSON.parse(require('fs').readFileSync(0,'utf8')).shape")
```

`SHAPE == complete` → fall through to the normal parse below, unchanged. Anything else (`absent` / `status-missing` / `empty`) → run the **recovery ladder** in `shared/forge-dispatch.md § Missing worker result (contract miss)`: salvage from disk → resume the same subagent (`SendMessage`, when present) → re-dispatch → `blocked`. That section is canonical for the ladder, the salvage bases, the repair wording and the `contract_miss` event; **do not restate any of them here**. Salvage invocation for this boundary:

```bash
SALVAGE=$(node "$FORGE_SCRIPTS_DIR/forge-worker-result.js" --salvage \
  --unit "execute-task/{T##}" --plan "$PLAN_PATH" \
  --summary "$WORKING_DIR/.gsd/milestones/{M###}/slices/{S##}/tasks/{T##}/{T##}-SUMMARY.md" \
  --events "$WORKING_DIR/.gsd/milestones/{M###}/{M###}-events.jsonl" \
  --events "$WORKING_DIR/.gsd/forge/events.jsonl" \
  --code-dir "$CODE_DIR" --since "$START_SHA" --vcs "${DISPATCH_VCS:-unknown}")
```

A rung that yields a status hands back a `recovered.block` — parse **that** with the rows below and continue the loop normally; the run is not stopped for a contract miss that was recovered. **This gate never pauses to ask the user** (AUTONOMY RULE intact): every rung is mechanical, and rung 4 is the existing `blocked` path with its existing item capture. `agent_id` for the resume rung, when needed, comes from the last `phase: "escaped"` line in `.gsd/forge/contract-miss.jsonl`.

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
- `status: done` → proceed to post-unit housekeeping, then **immediately continue loop** (do NOT pause or ask user)
- `status: partial` → write `continue.md`, update STATE, emit compact signal, tell the user `Trabalho parcial salvo em continue.md: {o que ficou feito}. Continua executável: {o que segue}. Decisão pendente: {ID ou nenhuma}. Para retomar: /forge-auto {RUN_ID}.`, **fire push (call-site 1):** use Push helper with message `"Forge {RUN_ID} travou — partial: {resumo do blocker}. Run pausado, requer ação manual."`, then **deactivate run NOW** (`node "$FORGE_SCRIPTS_DIR/forge-runs.js" --update "$RUN_ID" --json '{"active":false}'` — see `## Deactivate auto-mode indicator`), **stop loop**
- `status: blocked` → apply failure taxonomy before stopping; if no auto-recovery or recovery exhausted:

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

  Then **fire push (call-site 1):** use Push helper with message `"Forge {RUN_ID} travou — {classe do blocker}: {resumo}. Run pausado, requer ação manual."`, then **deactivate run NOW** (`node "$FORGE_SCRIPTS_DIR/forge-runs.js" --update "$RUN_ID" --json '{"active":false}'` — see `## Deactivate auto-mode indicator`), **stop loop**:

**Failure Taxonomy** (check `blocker` field in result, first match wins):

| Class | Signals | Auto-recovery |
|-------|---------|---------------|
| `context_overflow` | "context limit", "too long", "token" | Climb one tier up, then **re-resolve THROUGH routing** at the escalated tier (keeps the same `$DOMAIN`, so a `routing.<domain>.<phase>.<escalated-tier>` cell — or its `default` fallback — is honored on the retry): `ESCALATED_TIER=heavy` (`standard → heavy → max`); `ROUTE_JSON=$(node "$FORGE_SCRIPTS_DIR/forge-routing.js" --unit-type "$unit_type" --tier "$ESCALATED_TIER" --domain "$DOMAIN" --frontmatter-tier "$PLAN_TIER" --frontmatter-worker "$PLAN_WORKER" --cwd "$WORKING_DIR")`; `MODEL_ID=$(node -e "process.stdout.write(JSON.parse(process.argv[1]).chain[0].id)" "$ROUTE_JSON")`. If already `max` → stop loop, surface to user. Apply the thinking guard (Fable 5 + Opus 5) when escalating tiers. **This ladder is separate — it climbs tiers, it does NOT consume `chain[]` (the intra-tier chain, now cross-engine, walked via `--next-after`).** |
| `scope_exceeded` | "out of scope", "too broad", "multiple tasks" | Stop loop. Tell user: "Task scope too broad — ask forge-planner to split T## into smaller tasks." |
| `model_refusal` | "cannot", "I'm not able", "policy" | Walk the named cross-engine chain first (SAME Layer 2): `NEXT=$(node "$FORGE_SCRIPTS_DIR/forge-routing.js" --unit-type "$unit_type" --tier "$TIER" --domain "$DOMAIN" --frontmatter-tier "$PLAN_TIER" --frontmatter-worker "$PLAN_WORKER" --cwd "$WORKING_DIR" --next-after "$MODEL_ID")`. If `$NEXT` is non-empty, run it through the resolver and active host invocation adapter before re-dispatch; a missing Claude alias cannot discard a GPT member. If exhausted, stop and surface the refusal. **Does not escalate tier (never a 4th layer — MEM001).** |
| `429` | "rate limit", "429", "quota" | Same cross-engine chain walk as `model_refusal` (`forge-routing.js ... --next-after "$MODEL_ID"`). Chain exhausted → stop loop, surface to user. This is a `status: blocked` classification (Layer 2) — distinct from a transient 429 raised as an `Agent()` exception, which the Retry Handler (Layer 1) already handles; do not double-recover the same failure across layers. |
| `400` | "400", "bad request", "invalid" | Same cross-engine chain walk as `model_refusal` (`forge-routing.js ... --next-after "$MODEL_ID"`). Chain exhausted → stop loop, surface to user. |
| `tooling_failure` | "command not found", "permission denied", "ENOENT" | Stop loop. Tell user: "Tooling error — check that required tools are installed and accessible." |
| `external_dependency` | "API", "network", "not running", "connection refused" | Stop loop. Tell user: "External dependency unavailable — resolve and re-run /forge-auto." |
| `unknown` | anything else | Stop loop. Surface raw blocker to user. |

For the `model_refusal` / `429` / `400` next-member paths, re-enter the runtime guard instead of assigning a branch from engine metadata:

```bash
NEXT_MODEL_ID="$NEXT"
NEXT_ROUTE_JSON=$(node "$FORGE_SCRIPTS_DIR/forge-dispatch-resolve.js" \
  --unit-type "$unit_type" --plan "$PLAN_PATH" --unit-id "$unit_id" \
  --milestone "${RUN_ID:-{M###}}" --roadmap "$ROADMAP_PATH" \
  --host-runtime claude --worker-engine "$NEXT_ENGINE" --cwd "$WORKING_DIR" --json)
[ $? -eq 0 ] || { echo "✗ next-member resolver halted" >&2; exit 1; }
NEXT_EXPORTS=$(printf '%s' "$NEXT_ROUTE_JSON" | node "$FORGE_SCRIPTS_DIR/forge-dispatch-resolve.js" --shell-exports)
[ $? -eq 0 ] || { echo "✗ next-member resolver exports invalid" >&2; exit 1; }
eval "$NEXT_EXPORTS"
if [ "$DISPATCH_ALLOWED" != "true" ]; then
  dispatch_refusal_stop
  exit 1
fi
if [ "$DISPATCH_DECISION" = "advisory" ]; then
  printf '⚠ %s\n%s\n' "$DISPATCH_REASON_CODE" "$DISPATCH_HINT" >&2
fi
MODEL_ID="$NEXT_MODEL_ID"               # preserve the selected chain member after contract export
# WORKER_MODE=native -> canonical Agent(); WORKER_MODE=sidecar -> load shared/forge-sidecar-auto.md.
```

Auto-recovery attempts (context_overflow, model_refusal, 429, 400) count as units toward `COMPACT_AFTER`.

**Before any auto-recovery retry:** If the failed unit spawned a background task (visible via `TaskList` with `status: in_progress` and no owner), call `TaskStop({ task_id: <id> })` to terminate it cleanly before dispatching the retry.

**Node Repair gate (Layer 3 — disjoint from Layers 1 and 2):** Applies ONLY when `unit_type == execute-task`. Trigger: `status: done` AND `S##-VERIFICATION.md` rows show must_have drift (artifacts `substantive:false` / `wired:false`, test-quality flags) OR `status: partial` with must_haves unmet. `Agent()` throws → Layer 1. Automatic handling of `status: blocked` → Layer 2. An explicit operator choice uses the administrative decompose path after the settled-attempt gates. Do NOT overlap. See full spec: `shared/forge-dispatch.md § Node Repair`.

1. **Read prefs via the canonical engine CLI** (single-knob convenience form — reads the jsonc catalog per layer; legacy Markdown without jsonc hard-stops — see `shared/forge-prefs-cutover.md`; NEVER a 3-file cascade node -e merge, MEM001 M005):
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
   # is_large_task: derivado DETERMINISTICAMENTE do plano (review S04 R6) — frontmatter
   # large_task: true|false vence; senão heurística (>5 steps | >=3 artifacts | >250 linhas)
   IS_LARGE=$(node "$FORGE_SCRIPTS_DIR/forge-repair.js" --is-large-task "$PLAN" | node -e "process.stdout.write(String(JSON.parse(require('fs').readFileSync('/dev/stdin','utf8')).is_large_task))")
   # Demais campos: substituir '...' e os zeros pelos sinais REAIS — result block do worker
   # (failure_shape, worker_explained, must_haves_status), linhas do S##-VERIFICATION.md
   # (substantive_false, wired_false, missing_artifacts), S##-SYMBOL-CHECK.md (symbol_missing),
   # nível 4 do verifier (test_quality.{disabled,weak}) e severidade do context-monitor (severity).
   REPAIR_JSON=$(node "$FORGE_SCRIPTS_DIR/forge-repair.js" --classify \
     "$(node -e "process.stdout.write(JSON.stringify({failure_shape:'...',severity:'...',worker_explained:'...',signals:{missing_artifacts:0,substantive_false:0,wired_false:0,symbol_missing:0,test_quality:{disabled:0,weak:0},is_large_task:process.argv[1]==='true'}}))" "$IS_LARGE")")
   ```
   Capture `{strategy, reason}` from output.

5. **Dispatch strategy** (per `shared/forge-dispatch.md § Node Repair`):
   - `retry` → re-dispatch same `forge-executor` with `## Verification Failures` + `## Repair Hint` (reason) injected. Liveness banner: duração estimada `execute-task`.
   - `decompose` → idempotency guard: if `T##.1-PLAN.md` exists → skip dispatch. Otherwise:
     > Antes de despachar o forge-planner em decompose mode, exiba o **Spawn Liveness Banner** (ver `shared/forge-dispatch.md § Spawn Liveness Banner`) — duração estimada `plan-slice`: ~2–4 min.
     ```
     Agent({ subagent_type: 'forge-planner', prompt: <plan-slice template>
       + "\n\nMODE: decompose\nTARGET_TASK: {T##}\n\n## Unmet Must-Haves\n{diff list}\n\n## Why it failed\n{result/SUMMARY excerpt}" })
     ```
     After return, re-derive next unit (sub-tasks `T##.1`, `T##.2` … now visible via `forge-parallelism.js` — regex extended in T03).
     Safe single-task repair continuation (issue343 R9): before any owner mutation, stop/join the original worker and every possible descendant, keep its original request and receipt, and reconcile all physical roots using the host's actual attempt adapters. Call the real host API `forge-long-workflow-adapter.invoke(hostRuntime, loopMode, 'decompose-pause', currentOwnerInput, snapshot, liveAttemptOptions).result` and persist ONLY its returned snapshot. `liveAttemptOptions` supplies the original begin-bound `inspectAttempt`, actual `processProbe` and per-root `reconcileRoots` callbacks already used by the controller. It must observe the canonical ready receipt with a settled result of done, partial or blocked. Bind the original plan to the recorded execution input hash or to the validated milestone sidecar seal for the exact request and physical code contract. Only the canonical repair_count increment may differ from those original plan bytes. Unknown legacy hashes and changed original goals remain refused. This administrative pause records cancelled repair intent, releases that exact begin/lease and leaves the parent unchecked; it never accepts the parent's delivery. The workflow and current step count are retained. A missing/foreign attempt, unreconciled root or pending decision refuses before mutation.

     Owner mutation gate around this dispatch (issue 343, mandatory): after the idempotency guard and before the banner and planner above, choose the 2–4 sub-task IDs (`{T##}.1`, `{T##}.2`, …), open the owner intent and add the line `ANNOUNCED_SUBTASKS: {T##}.1,{T##}.2` to that planner prompt; after the planner returns and before re-deriving the next unit, admit exactly those bytes:
     ```bash
     MUTATION_JSON=$(node "$FORGE_SCRIPTS_DIR/forge-plan-validation.js" begin-mutation --operation decompose \
       --milestone "{M###}" --slice "{S##}" --parent "{T##}" --task "{T##}.1" --task "{T##}.2" \
       --owner "$WORKING_DIR" --cwd "$WORKING_DIR") || stop
     MUTATION_REF=$(node -pe 'JSON.parse(process.argv[1]).mutation.mutation_ref' "$MUTATION_JSON")
     node "$FORGE_SCRIPTS_DIR/forge-plan-validation.js" finish-mutation --ref "$MUTATION_REF" --cwd "$WORKING_DIR" || stop
     ```
     The canonical first child substitutes only the cancelled parent's already bound step reservation; max_steps and the counter are not reset or increased. Other children and the fresh parent verification charge normal steps and stop at the actual budget. After strict finish, use the same host adapter's `decompose-continue` command with the exact mutation_ref and paused snapshot plus fresh live attempt callbacks. Persist its returned child dispatch; no manual snapshot/step reset or parent done marker. Existing sub-task files do not prove admission. Unknown child proof keeps `decomposition-verification-required`; independent work can continue. When all child completions/deliveries are genuine, the controller automatically selects a fresh real parent execute-task bound to those proofs. Run its existing resolved worker to verify the original contract and complete normally. Only that actual new completion releases dependents; no old receipt, parent done marker or human acceptance is fabricated.

     `begin-mutation` runs only at the owner safe boundary (`plan-mutation-boundary-deferred` while a begin, lease or transaction is open) and the same request replays its open intent. `finish-mutation` admits the sub-tasks strictly (new announced IDs, explicit `depends`/`writes`, parent bytes unchanged except the `DECOMPOSED` line, no unknown reference or cycle) or refuses by name, writing nothing and keeping the intent and candidate bytes for correction. Until the admission exists the slice stays unready across restart: never re-derive or dispatch a sub-task over an open or refused intent, and never edit the mutation chain by hand.
   - `prune` → write entry to `{WORKING_DIR}/.gsd/milestones/{M###}/slices/{S##}/{S##}-CONTEXT.md § Decisions` (WORKING_DIR, not CODE_DIR) naming pruned requirement + rationale + task ID. In `forge-auto` with `review.ask_in_auto: defer`: **do NOT pause** — register and continue (AUTONOMY RULE).
   - `blocked` → fall through to existing `blocked → human` path.

6. **Append repair event:**
   ```bash
   echo "{\"ts\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"event\":\"repair\",\"unit\":\"execute-task/{T##}\",\"milestone\":\"${RUN_ID:-{M###}}\",\"slice\":\"{S##}\",\"task\":\"{T##}\",\"strategy\":\"$REPAIR_STRATEGY\",\"repair_count\":$REPAIR_COUNT_NEW,\"reason\":\"$REPAIR_REASON\"}" >> "$WORKING_DIR/.gsd/milestones/{M###}/{M###}-events.jsonl"
   ```

#### 6. Post-unit housekeeping

> **BATCH RULE (2026-08-24, turn consolidation):** compose every input FIRST (event line,
> STATE patch JSON, `$key_decisions_json`, the memory-policy stdin), then execute the SHELL
> of sub-steps a/b/c/d(policy)/e-reinject in **as few Bash invocations as possible — target
> ONE combined fence**. The fences below define WHAT runs and in what order, not how many
> tool calls you spend; each one as a separate invocation was measured at ~5 extra
> orchestrator turns per unit. `Agent()` dispatches (memory extraction) and conditional
> prose branches stay outside the combined fence.

**a) Append to per-milestone event log** — append one line to `{WORKING_DIR}/.gsd/milestones/{M###}/{M###}-events.jsonl` (M004+; create dir if missing):
```json
{"ts":"{ISO8601}","unit":"{unit_type}/{unit_id}","agent":"{agent_name}","milestone":"${RUN_ID:-{M###}}","status":"{done|blocked|partial}","summary":"{one-liner}"}
```
Each entry must be a single line. This is the orchestrator-side record; workers may also write their own entries to the SAME file. Append-only is atomic up to PIPE_BUF (~4KB POSIX / single-write NTFS) — event lines are <512B → safe without lockfile.

**Legacy:** if running pre-M004 (no `{M###}` resolved), append to `.gsd/forge/events.jsonl` global as before.

**b) Update per-milestone STATE** — advance to next unit position via `scripts/forge-state.js --update {M###} --json '{...}'`. The global `.gsd/STATE.md` dashboard is regenerated separately via `scripts/forge-dashboard.js` (called on boot/exit/phase-change per `multi_run.dashboard_refresh_on` pref).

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
  echo "[forge-auto] WARNING: no unit_id for decisions — skipping fragment write" >&2
fi
```

Where `key_decisions_json` is a JSON object `{ "unit_id": "$DECISIONS_UNIT_ID", "decisions": [...] }` built from the `key_decisions` field of the worker result. The global `.gsd/DECISIONS.md` is rebuilt from fragments during `complete-milestone` (forge-merger, S05). Do NOT write directly to `.gsd/DECISIONS.md` or any `M###-DECISIONS.md` file.

**d) Memory extraction** — first decide whether extraction is worth a model call.
Inference may run in the background, but owner publication must be joined at a
safe boundary before the next protected dispatch begins.

Run the deterministic policy before preparing the agent prompt. It must emit a `memory-policy` event whether it extracts or skips; malformed policy output or an execution error is **fail-open** (`extract`) so cost optimization never loses durable knowledge:
```bash
MEMORY_POLICY=$(printf '%s' "$RESULT_BLOCK" | node "$FORGE_SCRIPTS_DIR/forge-cost-policy.js" memory \
  --unit-type "$unit_type" --cwd "$WORKING_DIR" --stdin 2>/dev/null) || MEMORY_POLICY='{"decision":"extract","reason":"policy-error"}'
```
If `MEMORY_POLICY.decision != "extract"`, append the event and skip this subsection; do not create a background agent. Otherwise append the event and continue below.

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

Use `buildNativeInvocation` with active host capabilities for native delivery or
`forge-unit-sidecar --request` for a declared sidecar. Native delivery includes
the fresh Claude binding required by the common native contract and preserves
the resolved full
model ID and effort; unsupported capability is a named nonblocking failure.
Para milestone, a extração nativa passa pelo precheck e pela invocação supervisionada
com `milestoneTimeContext` da unidade de origem (§ Tempo da milestone).
Native output is accepted through an external JSON request passed to
`forge-unit-sidecar --accept-native-memory`; include the exact
`native.telemetry` object as `invocationTelemetry` in that request. Both routes
validate and persist a
ready receipt before owner publication.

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

Background inference uses `publicationSafe:false`, which returns `deferred` and
leaves the ready receipt replayable. Before any next protected dispatch, join
the extraction and replay the identical request with `publicationSafe:true`
plus `publicationBoundary.ownerJoined:true`, a fresh `checkedAt`, and every
overlapping protected snapshot listed as `ended`. Do not start that dispatch while
`publishExtraction` runs. Invalid/partial/blocked output, missing auth,
quarantine and publication failure warn without changing source-unit completion.
Only the publisher outcome can claim saved canonical memory.

<!-- forge:dispatch:end -->

**e-reinject) Must-haves re-injection diff (scope_reduction)** — runs after memory extraction, before progress tracking. Applies to `execute-task` units only.

Read `scope_reduction.reinject` from prefs (3-file cascade, pattern identical to `plan_check.mode`; default `auto`). If `off` → skip this step (PRUNE still registers in CONTEXT — independently of this pref).

```bash
REINJECT_RESULT=$(node "$FORGE_SCRIPTS_DIR/forge-repair.js" --reinject-diff \
  --plan "$WORKING_DIR/.gsd/milestones/{M###}/slices/{S##}/tasks/{T##}/{T##}-PLAN.md" \
  --verification "$WORKING_DIR/.gsd/milestones/{M###}/slices/{S##}/{S##}-VERIFICATION.md" \
  --pruned "$PRUNED_IDS" \
  --must-haves-status "$MUST_HAVES_STATUS_JSON" 2>/dev/null || echo '{"dropped":[],"capped":false}')
```

Where `PRUNED_IDS` = comma-separated IDs from any PRUNE decisions made in this unit's repair routing (empty if none); `MUST_HAVES_STATUS_JSON` = `must_haves_status` field from the worker result (if present).

If `dropped.length > 0`: store for the **next unit of the same slice**. When building the next unit's worker prompt (Step 3 `## Build worker prompt`), append:

```markdown
## Requisitos pendentes re-injetados

Os seguintes requisitos planejados não foram entregues pela unidade anterior e permanecem em aberto:
{bullet list of dropped items}
{if capped: "⚠ Lista truncada em 10 itens — ver S##-VERIFICATION.md para lista completa."}
```

Also append this same section to `{WORKING_DIR}/.gsd/milestones/{M###}/slices/{S##}/{S##}-SUMMARY.md` (create section if not present; append if exists). Items pruned via PRUNE are excluded from the diff (already registered in CONTEXT — do not re-inject).

**e-release) Ask for the claim release (unit boundary)** — runs after re-injection, before progress
tracking. Applies to units that went through the claim gate of step 1.7 (`execute-task`,
`review-fix`); skip otherwise.

Run the **canonical release invocation** of `shared/forge-claim-gate.md § Release lifecycle`
verbatim, with `RUN_ID`, `WORKING_DIR` and (per the B2 rule stated there) `CODE_DIR` bound to this
dispatch's values. The mechanisms, the two probes, the TTL rule and the flag set live in that
section — do not restate them here, and do not add flags it does not list.

**Fail-soft, by decision.** Asking for a release is *measuring*; a measurement that cannot be taken
leaves the claim standing, which is the safe side. A non-zero exit, invalid JSON or a refused
request (`held: true`) echoes one line and the loop **continues** — it never stops the loop, never
deactivates the run and never escalates. This is the deliberate opposite of the pre-dispatch gate of
step 1.7, which is enforcing; the reason for the asymmetry is written in the spec section above.

The `claim-release` event is written **by the module**, not narrated here
(`shared/forge-dispatch.md § Event claim-release`).

**e) Track progress:**
```
session_units += 1
completed_units.append("✓ {T##} — {resultado} · executor {nativo|sidecar} {engine} ({modelo})")
```
`{T##}` é o ID da unidade (task, slice ou milestone) e `{resultado}` é o resultado dela em uma frase. Executor, engine e modelo (resolvido no nativo, enviado no sidecar) vêm da mesma rota usada no despacho; o que faltar fica `desconhecido`.

#### 7. Pause + checkpoint check

> **BATCH RULE (2026-08-24):** same as Step 6 — the rate-limit probe read, the pause-file
> checks and the heartbeat/claim shell below belong in as few Bash invocations as possible
> (target one combined fence per outcome path).

After incrementing `session_units`:

**Rate-limit handoff check** — runs BEFORE the pause check. Detects when this account's usage window is exhausted and hands off to another account (account exhaustion is more urgent than a queued pause). Gated by prefs: resolve `HANDOFF_IN_AUTO` (`accounts.handoff_in_auto`, default `on`) and `HANDOFF_THRESHOLD` (`accounts.handoff_threshold`, default `90`). If `HANDOFF_IN_AUTO == off`, skip this entire check.

Read the freshest rate-limit bridge the statusline wrote (most-recently-modified `forge-ratelimit-*.json` in the tmpdir, within 120s — that is this session's; the orchestrator's own statusline renders continuously while the loop runs):

```bash
node -e '
const fs=require("fs"),os=require("os"),path=require("path");
const dir=os.tmpdir(); let best=null;
try { for (const f of fs.readdirSync(dir)) {
  if(!/^forge-ratelimit-.*\.json$/.test(f))continue;
  const p=path.join(dir,f),st=fs.statSync(p);
  if(Date.now()-st.mtimeMs>120000)continue;
  if(!best||st.mtimeMs>best.m)best={m:st.mtimeMs,p};
}} catch{}
if(!best){console.log(JSON.stringify({available:false}));process.exit(0);}
let rl={};try{rl=JSON.parse(fs.readFileSync(best.p,"utf8"));}catch{}
const wins=[["5h",rl.five_hour],["7d",rl.seven_day]].filter(([,w])=>w&&typeof w.used_percentage==="number");
if(!wins.length){console.log(JSON.stringify({available:false}));process.exit(0);}
wins.sort((a,b)=>b[1].used_percentage-a[1].used_percentage);
const [label,w]=wins[0];
console.log(JSON.stringify({available:true,window:label,used:Math.round(w.used_percentage),resets_at:w.resets_at||null,account:rl.account||null}));
'
```

- If `available == false` → no usage data (API-key user, or statusline never rendered rate_limits). Skip — fall through to the Pause check.
- If `available == true` AND `used >= HANDOFF_THRESHOLD` → **trigger the handoff**: go to `## Account Handoff Procedure`, passing `{window, used, resets_at, account}`. That procedure checkpoints, deactivates this run, emits the relaunch instructions, fires a push, and **stops the loop**. Do NOT continue to the next unit.
- Otherwise → fall through to the Pause check.

**Pause check** — multi-run-aware (M004). Checks the run-scoped pause file first, then the legacy global pause file (for compat):

```bash
# M004 scoped: .gsd/forge/pause-{RUN_ID} where RUN_ID is this orchestrator's run id (e.g. M065)
PAUSE_SCOPED=".gsd/forge/pause-${RUN_ID}"


if [ -f "$PAUSE_SCOPED" ]; then
  rm -f "$PAUSE_SCOPED"
  # Deactivate THIS run only — never touches other runs' state
  node "$FORGE_SCRIPTS_DIR/forge-runs.js" --update "$RUN_ID" --json '{"active":false}' >/dev/null 2>&1 || \
    { echo "Missing selected run or run update failed; refusing global fallback" >&2; exit 1; }
fi
```

`RUN_ID` was set during activation (see Step "Activate auto-mode indicator" above; multi-run version sets `RUN_ID=$ARGUMENTS` or derives from STATE.md when called with no args + single-run workspace).

Emit and **stop loop**:
```
⏸  Auto-mode pausado após {session_units} unidades: {resultado até aqui em uma frase}.
{completed_units list, one per line}

Salvo: {o que ficou salvo — STATE, continue.md ou checkpoint}.
Continua executável: {next_action from STATE.md}.
{Decisão pendente: {ID} — {pergunta curta}, somente quando houver}
→ Retomar: /forge-auto {RUN_ID}
```

**Context checkpoint** (only fires if the user explicitly set `compact_after` in prefs AND `session_units >= COMPACT_AFTER`):
- Append to events.jsonl: `{"ts":"{ISO8601}","unit":"checkpoint","agent":"orchestrator","milestone":"${RUN_ID:-{M###}}","status":"checkpoint","summary":"{session_units} unidades concluídas"}`
- Reset counters: `session_units = 0`, `completed_units = []`
- **Continue the loop immediately** — do NOT stop.

---

## Deactivate auto-mode indicator

Before ANY exit (final report, blocked, partial, or pause), deactivate the marker (M005+ pattern):
```bash
if [ -n "$RUN_ID" ]; then
  node "$FORGE_SCRIPTS_DIR/forge-runs.js" --update "$RUN_ID" --json '{"active":false}' > /dev/null
  node "$FORGE_SCRIPTS_DIR/forge-dashboard.js" --cwd "$WORKING_DIR" > /dev/null || true
else
  { echo "Missing selected run or run update failed; refusing global fallback" >&2; exit 1; }
fi
```

---

## Account Handoff Procedure

Invoked from Step 7 when the active account's tightest usage window crossed `HANDOFF_THRESHOLD`. Inputs: `{window, used, resets_at, account}` (account = this session's `FORGE_ACCOUNT`, or null for the default Keychain login). **This is a sanctioned stop** — account exhaustion is a hard external limit, not an AUTONOMY-RULE violation. The handoff is always a *relaunch* (a running session cannot switch its own account); on-disk state makes `/forge-auto` resume seamlessly.

**1. Checkpoint.** Write `continue.md` for the active slice per `## Continue-Here Protocol` (so the next session resumes exactly here). Append an events.jsonl line:
`{"ts":"{ISO8601}","unit":"account-handoff","agent":"orchestrator","milestone":"${RUN_ID:-{M###}}","status":"handoff","summary":"janela {window} em {used}% — checkpoint + troca de conta"}`

**1b. Supervisor sentinel.** Write `.gsd/forge/handoff-request.json` so the `forge-run` supervisor (if one is driving this headless session) switches accounts and resumes automatically: `{"run_id":"{RUN_ID}","account":"{account}","window":"{window}","used":{used},"resets_at":{resets_at|null},"ts":"{ISO8601}"}`. Harmless without a supervisor — a plain `/forge-auto` just leaves the file (cleared on the next supervised run). The supervisor consumes and deletes it.

**2. Resolve the next account.** List registered accounts and pick a candidate with a token that is NOT the current one:

```bash
node "$FORGE_SCRIPTS_DIR/forge-accounts.js" --list --json
```

From the JSON, candidates = accounts where `has_token == true` AND `name != {account}` (when `{account}` is null, every token-bearing account qualifies). Prefer one with the most `days_left` if several. The switch command for the chosen `NEXT` is simply `forge-accounts use {NEXT}` (in a terminal it launches claude on that account directly).

**3. Deactivate this run** — see `## Deactivate auto-mode indicator` (deactivate `$RUN_ID` only; never touches other runs). This is what stops the loop; the marker staying recoverable lets the relaunched session resume.

**4. Emit the handoff message and STOP the loop.**

If a `NEXT` candidate exists:
```
⚠  Conta esgotada — janela {window} em {used}%. Checkpoint salvo.
   Milestone {RUN_ID} pausado em: {next_action from STATE.md}

   Para continuar na conta '{NEXT}', rode no seu terminal:
     forge-accounts use {NEXT}     ← abre o Claude Code nessa conta
   Depois: /forge-auto {RUN_ID}    ← retoma do checkpoint automaticamente
```

If NO alternative account is registered:
```
⚠  Conta esgotada — janela {window} em {used}%. Checkpoint salvo.
   Milestone {RUN_ID} pausado em: {next_action from STATE.md}

   Nenhuma conta alternativa registrada. Registre uma e retome:
     forge-accounts add <nome>      (no terminal; precisa de `claude setup-token`)
     forge-accounts use <nome>      → abre o Claude Code nessa conta
   Depois: /forge-auto {RUN_ID}
```

**5. Fire push** (reuse the Push helper): message `"Forge {RUN_ID} — conta esgotada (janela {window} {used}%). Checkpoint salvo; troque de conta para retomar."`

**Secondary trigger (429 on dispatch):** if `Agent()` fails with a usage-limit / quota-exhaustion error (not a transient network/stream error — those go through the Retry Handler), route here instead of the generic CRITICAL stop: run this same procedure with `{window: "5h", used: 100, resets_at: null, account}` (best-effort, since the bridge may lag the real 429). Everything else is identical.

---

## Final Report (milestone complete)

**Fire push (call-site 3):** After printing the Final Report below, use Push helper with message `"Forge {RUN_ID} — milestone completa. {N} slices entregues."` (N = count of slices in the report table).

<!-- forge:linked-task:cleanup-order:start -->
Milestone com contrato e task ligada (§ Tempo da milestone, trecho Task ligada e endpoint): a limpeza de isolamento abaixo só roda depois de ACK real de `complete-milestone` → endpoint `--verify` → `--record` → `--handoff` → início da task por `/forge-task --resume {T}` (lifecycle `started`), ou depois do encerramento explícito da cadeia. Com a cadeia bloqueada ou aguardando início explícito, não rode a limpeza abaixo: ela fica adiada com o motivo nomeado no relatório (`Limpeza de isolamento de {M} adiada: {cadeia bloqueada: código | aguardando início explícito da task ligada {T}}.`) e volta a ser elegível no início real ou no encerramento explícito da cadeia. A política (`worktree_cleanup_on_complete`, `milestone_cleanup`) não muda. Milestone sem task ligada segue exatamente como abaixo.

<!-- forge:linked-task:cleanup-order:end -->
**Isolation cleanup** — runs ONLY here (milestone complete), never on pause/blocked/partial exits (the branch/worktree must survive for resume). No-op when `ISOLATION_MODE == shared`. In `branch` mode it checks the repo back out to the default branch (the `forge/{run}` branch is kept for PR/merge by the operator). In `worktree` mode it removes the worktree only if `worktree_cleanup_on_complete: true` in prefs:

```bash
node "$FORGE_SCRIPTS_DIR/forge-isolation.js" --cleanup --run "${RUN_ID:-<active milestone ID>}" --cwd "$WORKING_DIR" || true
```

If the cleanup output contains `status: "error"` entries, surface them in the final report (advisory — do not fail the milestone).

```
✓ Milestone {M###} completo: {resultado em uma frase}

Validação: {n de m critérios verificados nos S##-DELIVERY.json}{; pendências: IDs}
Fatos separados: implementação {estado}; revisão {estado}; CI {estado}; merge {estado}; instalação {estado}; aceite humano {estado}

Entregável: {CODE_DIR e branch observados}; commits {quantidade observada}.
Com `auto_commit:false`, informe código sem commits quando aplicável; não declare a branch pronta para push/PR sem conferir os commits. A integração na branch default é do OPERADOR; o loop nunca integra.

Slices entregues:
| Slice | Título | Tasks |
|-------|--------|-------|
| S01   | ...    | 3     |

⚖ Review — digest da milestone:
| Slice | Objeções | Corrigidas (concedidas) | Triadas | Follow-ups |
|-------|----------|-------------------------|---------|------------|
| S01   | 5        | 2                       | 1       | 0          |
{follow-up lines, if any: "R# path:line — <objeção>" → item {I-id} (.gsd/items/)}

Arquivos principais: {key_files dos S##-SUMMARY.md, um por linha}
Decisão pendente: {ID — pergunta curta, ou nenhuma}
→ Próximo passo: {PR da branch `forge/{run}` pelo operador ou /forge-new-milestone <descrição>}
```

Cada `{estado}` cita a própria evidência (SUMMARY, DELIVERY, REVIEW, execução de CI, merge, registro de instalação, UAT) ou fica `pendente`; sem evidência, `desconhecido`. O loop não roda CI, não integra nem instala, então esses fatos nunca são inferidos da conclusão da milestone.

The review digest is built from the `review` / `review-triage` events in `events.jsonl` (fallback: scan the `**Outcome:**` lines of each `{S##}-REVIEW.md`). Omit the section entirely when the milestone had zero objections.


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

2. Write the per-run state `.gsd/milestones/{M###}/{M###}-STATE.md` (via `scripts/forge-state.js` — never the root `.gsd/STATE.md`) to point to this task with `phase: resume`, then run `node scripts/forge-dashboard.js --cwd "$WORKING_DIR"` to regenerate the dashboard.
3. Emit compact signal and stop.

On resume: STATE has `phase: resume` → read `continue.md`, inline into worker prompt with instruction "Resume from continue.md — skip completed work, start from Next Action."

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
