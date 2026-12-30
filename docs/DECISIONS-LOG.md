# Forge — Decisions Log (histórico de decisões de arquitetura)

Registro histórico movido do `CLAUDE.md` em 2026-08-23: as entradas somavam ~88% daquele
arquivo (~29k tokens) e entravam no contexto de toda sessão e de todo subagente — pagas em
cada turno, sem serem instrução. Cada entrada narra o problema, a decisão e a prova, no
formato original. **Novas entradas entram no fim deste arquivo**; os invariantes vigentes
ficam resumidos em `CLAUDE.md § Decisões de arquitetura`.

### Orquestrador no contexto principal (não como agente)
O dispatch loop roda no contexto principal do Claude Code (via commands), não como um agente separado. Isso permite que o orquestrador acesse a tool `Agent` para despachar workers. Decisão tomada após bug onde agente orquestrador não podia spawnar sub-agentes.

### Context isolation obrigatória
Cada unidade roda em agente fresh com contexto isolado. O orquestrador monta o prompt com artefatos inlined. Isso evita acúmulo de tokens e permite milestones grandes.

### Compaction Resilience — forge-auto continua após auto-compact
`forge-auto` é projetado para rodar até a milestone terminar sem intervenção. Quando o Claude Code auto-compacta o contexto (ao atingir ~100-128k tokens), o estado in-memory do orquestrador (`PREFS`, `session_units`, etc.) some. O **Compaction Resilience Protocol** detecta variáveis indefinidas, relê todos os arquivos de estado do disco (`.gsd/STATE.md`, prefs, AUTO-MEMORY) e reinicializa o loop — sem parar, sem avisar o usuário. O sinal persistente é `auto-mode.json` com `active: true`: enquanto esse arquivo existir com active true, o loop nunca deve parar por compactação. `compact_after` nas prefs é opcional e só faz sentido para quem quer checkpoints manuais explícitos.

### Autonomy rule no forge-auto
Adicionada regra explícita AUTONOMY RULE — CRITICAL no forge-auto para impedir que Claude pause entre unidades para pedir confirmação. O comportamento natural do Claude é "check in" após trabalho significativo — a diretiva forte é necessária.

### Memory quality gate (3 perguntas)
Memórias só são salvas se passam em 3 critérios: project-specific, non-obvious, durable. Evita poluição com best practices genéricas ou fixes one-off.

### Ambiguity scoring no discuss
forge-discusser usa scoring por dimensão (scope, acceptance, tech, dependencies, risk) com threshold de 70 pontos. Garante que perguntas importantes sejam feitas antes de planejar.

### Failure taxonomy com auto-recovery
Blockers são classificados por tipo (context_overflow, scope_exceeded, model_refusal, tooling_failure, external_dependency) com estratégia de recovery automática por classe. context_overflow retenta com modelo maior; model_refusal retenta com modelo diferente.

### Rename gsd-* → forge-*
Projeto renomeado de gsd-agent para forge-agent. Agentes renomeados de gsd-* para forge-*. Instaladores precisam limpar arquivos gsd-* legados (bug corrigido em da6453d).

### Install.ps1 usa caminhos com backslash
PowerShell precisa de `\` literal nos paths. Quando arquivo é gerado por Claude, `\f` é interpretado como form feed (0x0C). Corrigido em da6453d — qualquer edição futura no install.ps1 deve verificar que `\f` não vira form feed.

### Coding standards auto-detectados
`/forge-init` detecta lint, format, test configs e escreve `.gsd/CODING-STANDARDS.md`. O researcher enriquece com Asset Map e Pattern Catalog. Executors recebem seções relevantes injetadas no prompt.

### Multi-layer config (3 níveis)
Prefs resolvidas em cascata: user-global → repo shared → local gitignored. Permite configurar modelos por projeto sem afetar outros projetos.

### Event log append-only
Cada dispatch grava uma linha em `.gsd/forge/events.jsonl`. Usado para debugging pós-hoc e como sinal para memória emergente.

### forge-ask é modo conversa — nunca implementa
`/forge-ask` é estritamente read-only para arquivos de projeto. Regras absolutas injetadas no topo do comando:
- Não modifica, cria ou corrige source files — nem uma linha
- Se detectar bug/melhoria: menciona na conversa, não corrige
- Se usuário pedir implementação: redireciona para `/forge-next` ou `/forge-auto`
- Único `Write` permitido: `.gsd/sessions/*.md` e `.gsd/DECISIONS.md` via "salvar decisão"
- Brainstorm disponível via `"brainstorm: X"` — invoca `Skill("forge-brainstorm")`, produz artefato de planejamento, não código
- Auto-sugere brainstorm quando usuário descreve ideia nova sem BRAINSTORM.md existente

### AskUserQuestion no forge-discusser
O discusser usa `AskUserQuestion` (diálogo estruturado com botões) em vez de perguntas brutas em texto. Cada dimensão abaixo do threshold de clareza (< 70) gera uma pergunta com 2–4 opções contextuais geradas pelo Opus. Usuário sempre pode digitar via "Other".

### EnterPlanMode / ExitPlanMode na fase discuss
O forge-discusser chama `EnterPlanMode` no início: fica em modo read-only durante toda a fase de perguntas. Só escreve o CONTEXT.md (o "plano"). Ao terminar, `ExitPlanMode` apresenta o CONTEXT para aprovação antes de planning começar.

### effort + thinking configuráveis por fase
Agentes Opus têm `thinking: adaptive` e `effort: medium` no frontmatter. Agentes Sonnet têm `effort: low`. Configurável via `forge-agent-prefs.md` (seções `effort:` e `thinking:`). O orquestrador lê `EFFORT_MAP` e `THINKING_OPUS` de PREFS e injeta no header do prompt de cada worker.

### WebSearch/WebFetch no forge-researcher
O researcher agora faz 3–5 buscas web após a exploração local: pitfalls conhecidos de dependências, breaking changes em versões pinadas, best practices. Registrado em `## Sources` do RESEARCH.md com nível de confiança.

### Skill composition via Skill tool
Skills são chamadas com `Skill(name, args)` diretamente no contexto do orquestrador. Antes eram delegadas a um subagente (forge-planner) que procurava o SKILL.md no disco — frágil e com cold-start. Regra: skills são auto-suficientes, só passar IDs como args.

### Risk radar automático antes de plan-slice high-risk
O orquestrador checa `risk:high` no ROADMAP antes de despachar `plan-slice`. Se `S##-RISK.md` não existe, invoca `Skill("forge-risk-radar")` no contexto principal. O RISK.md produzido é injetado no prompt do forge-planner.

### Hooks expandidos (SubagentStart/Stop + PreCompact)
`forge-hook.js` agora trata 5 eventos: `PreToolUse`, `PostToolUse` (dispatch tracking), `SubagentStart`/`SubagentStop` (timing real dos workers), `PreCompact` (backup de STATE.md antes de compressão de contexto). `merge-settings.js` registra todos os 5 automaticamente ao ativar a status line.

### TaskList cleanup de tasks órfãs
Ao iniciar `/forge-auto` ou `/forge-next`, o orquestrador chama `TaskList` e marca como `completed` qualquer task em `in_progress` de sessões anteriores interrompidas (Ctrl+C, terminal fechado).

### AskUserQuestion no forge-new-milestone (fase discuss inline)
O Step 4 do `/forge-new-milestone` usa `AskUserQuestion` sequencial em vez de "ask ALL questions at once". Uma pergunta por vez, com 2-4 opções concretas derivadas do contexto. O mesmo vale para os worker prompts de `discuss-milestone` e `discuss-slice` nos templates do orquestrador.

### Security gate automático antes de execute-task
O orquestrador varre `T##-PLAN.md` por keywords de segurança (auth, token, crypto, password, secret, jwt, oauth, etc.) antes de despachar `forge-executor`. Se detectado e `T##-SECURITY.md` não existe → invoca `Skill("forge-security")` no contexto principal. O checklist produzido é injetado no prompt do executor como `## Security Checklist` — tratado como must-have igual ao T##-PLAN.md.

### forge-security skill
Nova skill em `skills/forge-security/SKILL.md`. Analisa o plano de uma task/slice, mapeia domínios de segurança ativos (auth, authz, crypto, input validation, secrets, injection, XSS, transport) e produz checklist focado e stack-específico. Não gera advice genérico — cada item é rastreável a algo no plano. Risk level HIGH se auth/authz/crypto envolvidos.

### Decisões distribuídas por fase — DECISIONS.md como overview
Workers não recebem mais DECISIONS.md. Cada fase injeta decisões do seu próprio escopo:
- `execute-task` → seção `## Decisions` do S##-CONTEXT.md ("Slice Decisions")
- `plan-slice` → M###-CONTEXT.md completo ("Milestone Context") + S##-CONTEXT.md completo ("Slice Context")
- `plan-milestone` → M###-CONTEXT.md completo via "Context (discuss decisions)" — sem DECISIONS.md
- `discuss-slice` → seção `## Decisions` do M###-CONTEXT.md (milestone-level, locked)
- `discuss-milestone` → last 30 rows de DECISIONS.md (decisões de milestones anteriores, sem CONTEXT.md ainda)
DECISIONS.md continua sendo populado (discusser step 5 + orchestrator key_decisions housekeeping) e lido por `/forge-explain decisions` como overview global auditável.

### forge-completer security scan
O `forge-completer` executa um security scan nos arquivos modificados antes de fechar um slice (step 3, antes do lint gate). Detecta padrões suspeitos (eval, innerHTML, SQL concatenado, secrets em logs) e registra em `## ⚠ Security Flags` no S##-SUMMARY.md. É documentação — não bloqueia o complete.

### forge-memory auto-promotion para CLAUDE.md
Após cada extração, `forge-memory` verifica candidatos com `confidence >= 0.85` AND `hits >= 3`. Padrões que passam nesse threshold são promovidos automaticamente para a seção `## Forge Auto-Rules` do `CLAUDE.md` do projeto. Não promove: preference/environment, one-off bug fixes, duplicatas. Fecha o loop capture → promote do sistema de memória emergente.

### forge-researcher Security Considerations
O researcher inclui seção `## Security Considerations` no RESEARCH.md quando o escopo envolve auth, crypto, dados, APIs externas, input do usuário, ou secrets. Omite a seção inteiramente se nenhum desses domínios estiver em escopo.

### auto-mode started_at persistido em arquivo
Shell state não persiste entre chamadas do `Bash` tool — cada chamada inicia uma nova shell. `$FORGE_STARTED_AT` era vazio nas heartbeats subsequentes à ativação, gerando JSON inválido no `auto-mode.json` (`{"active":true,"started_at":,...}`). A statusline falhava no `JSON.parse` e o indicador AUTO desaparecia na transição entre slices. Fix: timestamp gravado em `.gsd/forge/auto-mode-started.txt` na ativação; heartbeats lêem com `cat` (sem dependência de variável de shell).

### forge-auto: proibido executar inline quando Agent() falha
Quando `Agent()` lança exceção (API 500, timeout, tool indisponível), o Claude não tinha instrução explícita e "improvisava" executando o trabalho inline no contexto principal — quebrando o context isolation. Agora há regra CRITICAL: ao falhar o dispatch, desativar auto-mode, parar o loop, e surfacar o erro ao usuário. Executar inline nunca é fallback aceitável.

### forge-auto ignora argumentos (resume é automático)
`/forge-auto` não aceita argumentos. O auto-resume é automático via detecção de `auto-mode.json` (`active: true` + dentro de 60 min). Argumentos como `resume` eram lidos como texto livre, podendo causar comportamento inesperado. Agora há instrução explícita de ignorar silenciosamente qualquer argumento.

### forge-statusline: versão remota no indicador de update
Em vez de `↑ novos commits`, a statusline mostra a versão exata disponível no remoto (ex: `↑ v0.23.0`). Usa duas chamadas `git ls-remote` separadas: HEAD check primeiro, depois `--tags` somente se houver update. Duas chamadas separadas (em vez de uma com padrão entre aspas) evita o bug do Windows onde `cmd.exe` trata aspas simples como literais, fazendo git não encontrar nenhuma tag.

### forge-statusline: cache invalidado após push automático
Após squash-merge + push (quando `auto_push: true`), o cache de 10 minutos do update check ficava com `has_update: false`, impedindo que a statusline refletisse o novo estado imediatamente. O `forge-completer` agora deleta `{tmpdir}/forge-update-check.json` após o push. O `/forge-update` também invalida o cache após reinstalar.

### LEDGER.md — contexto compacto que sobrevive ao cleanup
Após um milestone fechar, os arquivos de milestone/slice/task são arqueologia: o valor real já foi extraído para `AUTO-MEMORY.md`, `DECISIONS.md` e `CODING-STANDARDS.md`. O `forge-completer` (complete-milestone) grava uma entrada compacta (≤15 linhas) em `.gsd/LEDGER.md` antes de qualquer cleanup. Essa entrada resume o que foi construído, slices, key files e key decisions — contexto suficiente para subagentes futuros consultarem sem carregar arqueologia. O LEDGER é append-only e nunca é deletado/arquivado independente da configuração de `milestone_cleanup`.

### milestone_cleanup — arqueologia descartável após milestone concluído
Controlado por `milestone_cleanup: keep|archive|delete` nas prefs. Padrão `keep` (comportamento anterior). `archive` move `.gsd/milestones/M###/` para `.gsd/archive/M###/`. `delete` remove inteiramente. O cleanup acontece no step 6 do `complete-milestone`, depois que o LEDGER.md foi gravado. Arquivos duráveis (`AUTO-MEMORY.md`, `DECISIONS.md`, `CODING-STANDARDS.md`, `STATE.md`, `LEDGER.md`) nunca são tocados.

### MCP management integrado ao Forge
Adicionado gerenciamento de MCPs (Model Context Protocol) com catálogo centralizado em `forge-mcps.md` (shared reference instalado em `~/.claude/`). Sete servidores catalogados: fetch, context7, postgres, redis, github, puppeteer, sqlite + bundle `security` (semgrep, snyk, trivy). MCPs com credenciais (postgres, redis) usam shell wrappers que lêem `.env` em runtime — zero secrets no `settings.json`. `/forge-mcps` é o comando principal; `/forge-config mcps` é alias. `/forge-init` auto-detecta stack e sugere MCPs relevantes.

### PostCompact hook + compact-signal.json recovery
O hook `PostCompact` (não `PreCompact`) escreve `compact-signal.json` em `.gsd/forge/` sempre que o forge-auto está ativo no momento da compactação. No início de cada iteração do loop, o orquestrador verifica a existência desse arquivo: se presente, relê todos os artefatos de estado do disco (`STATE.md`, prefs, `AUTO-MEMORY.md`), reinicializa as variáveis de sessão e deleta o sinal — continuando sem interromper o milestone. Isso fecha o gap que havia no `PreCompact` hook: o hook `Pre` roda antes da compactação ocorrer e não sabe se o contexto será de fato compactado; o `Post` roda após e tem certeza. Implementado em `scripts/forge-hook.js` e detectado em `commands/forge-auto.md`.

### Pesquisa livre na web — combate ao viés de memória interna
Débito técnico identificado: os agentes Forge dependiam quase exclusivamente de `AUTO-MEMORY.md` e conhecimento interno, raramente fazendo buscas web. Resultado: alucinação de APIs, patterns desatualizados, retrabalho em verificação. Correção: `forge-executor` e `forge-discusser` ganharam `WebSearch`/`WebFetch` no frontmatter; todos os agentes (executor, discusser, planner, researcher) têm agora um bloco explícito "pesquise livremente quando incerto" com budget por unidade (3 para executor, 4 para discusser, 5 para planner/researcher). O discusser deve pesquisar fatos externos antes de perguntar ao usuário. Inspirado nas extensões `search-the-web` e `google-search` do gsd-2.

### Brave Search MCP adicionado ao catálogo (opt-in)
`brave-search` adicionado a `shared/forge-mcps.md` como MCP global **opt-in** (não auto-instalado). Requer `BRAVE_API_KEY`. Wrapper shell lê a chave de `.env` em runtime. Útil para search determinístico/estruturado, mas **não é necessário**: o `WebSearch` nativo do Claude Code usa o tool server-side da Anthropic (igual ao gsd-2 native-search.js), sem chave do usuário. Investigação no gsd-2 confirmou: ele só usa Brave/Tavily quando `PREFER_BRAVE_SEARCH=1` ou provider não-Anthropic; caso contrário injeta `web_search` nativo. Logo Brave é ganho marginal (snippets ranqueados, cap previsível 2000q/mês), não requisito.

### Tier 1 MCPs auto-instalados (fetch + context7)
`install.sh` e `install.ps1` auto-instalam `fetch` e `context7` em `~/.claude/settings.json` no final do fluxo — zero credenciais, zero perguntas. Idempotente: checa `--mcp-list` antes. Respeita opt-out: se usuário remover manualmente, arquivo `~/.claude/forge-mcps-skipped.txt` previne re-add em upgrades futuros. MCPs com credenciais (`brave-search`, `github`, `postgres`, etc.) continuam opt-in via `/forge-mcps add <name>` ou sugeridos pelo `/forge-init` baseado na stack detectada.

### Lean orchestrator (workers leem próprios artefatos)
Workers recebem caminhos de arquivo no prompt em vez de conteúdo inlado. Cada worker usa a tool `Read` em seu contexto isolado para carregar apenas o que precisa. O resultado é redução de ~10-50K tokens por unidade para ~500 tokens no prompt do worker — crescimento de contexto do orquestrador cai para zero entre unidades. Exceções mantidas inladas: `TOP_MEMORIES` (pequeno, pré-processado) e `CS_LINT` (poucas linhas, necessário para lint imediato). A dispatch table centralizada em `shared/forge-dispatch.md` é compartilhada entre `forge-auto` e `forge-next`, evitando duplicação. Caminhos passados a workers devem ser absolutos ou relativos ao `WORKING_DIR`; arquivos opcionais usam a diretiva "Read if exists".

### /forge REPL shell como entry point unificado
`/forge.md` é um thin router com budget máximo de 5K tokens (< 300 linhas). Cabe dentro do budget de re-attachment do Claude Code após compactação, garantindo que o loop não seja interrompido mesmo após auto-compact. O REPL mantém um `AskUserQuestion` loop que detecta `compact-signal.json` no início de cada iteração, reinicializa o estado e despacha skills. O `/forge` substitui `/forge-auto` como entry point principal para milestones; `/forge-auto` permanece como alias para compatibilidade retroativa.

### Migração de comandos para skills com shims de compatibilidade
Na migração inicial (`ba6fdac`), `forge-auto`, `forge-task` e `forge-new-milestone` foram movidos de `commands/` para `skills/` com `disable-model-invocation: true`; os comandos tornaram-se shims de compatibilidade. A migração seguinte (`dac59f3`) aplicou a mesma flag em lote às demais skills. A justificativa antes associada ao #26251 — prevenir uma invocação ao carregar contexto — não foi demonstrada e não sustenta essa escolha: a flag restringe a invocação pelo modelo. Em `c5fb570`, ainda em 15/04/2026, ela já foi removida de `forge-auto`, `forge-task`, `forge-new-milestone`, `forge-status` e `forge-help` para permitir chamadas por `Skill()`. O inventário deliberado posterior está em [Política de invocação das skills](skill-invocation-policy.md); este histórico não comprova o comportamento da UI atual do Claude Code.

### Compact-safe token budget para /forge e skills
O budget de `/forge.md` é mantido abaixo de 5K tokens para garantir que caiba no budget de re-attachment do Claude Code após compactação (que reserva espaço para `CLAUDE.md` + arquivos de comando ativos + overhead). Skills invocadas via `Skill()` tool rodam em contexto isolado — não consomem budget do `/forge.md`. O pós-compactação acomoda: `CLAUDE.md` (~15K tokens) + `/forge.md` (< 5K) + overhead de re-attachment (~2K) = ~22K tokens, bem dentro do limite mínimo de contexto do Claude Code.

### Tier-only model routing (M002 S04)
Modelo agora resolvido por tier (`light`/`standard`/`heavy`/`max`) via `PREFS.tier_models`, não por fase. A tabela canônica `unit_type → tier → default_model` vive em `shared/forge-tiers.md`; o algoritmo de 5 passos com exemplos está em `shared/forge-dispatch.md § Tier Resolution`. Override precedence (maior ganha): `tier:` frontmatter explícito > `tag: docs` (força light) > risk escalation (`plan-slice` em slice `risk:high` → `max`) > unit_type default. Operador re-roteia um tier inteiro editando `tier_models.<tier>` em `forge-agent-prefs.md § Tier Settings` — zero mudanças de código. O evento `dispatch` em `events.jsonl` é estendido additivamente com os campos `tier` e `reason` (compatível com leitores S03 que ignoram campos desconhecidos).

### Tier `max` — Fable 5 como escalação seletiva (não default)
Com a chegada do Claude Fable 5 (`claude-fable-5`, $10/$50 por MTok — exatamente 2x o Opus 4.8), o roteamento ganhou um quarto tier `max` usado apenas onde raciocínio de fronteira tem maior alavancagem por dólar: (1) **`plan-milestone`** — default `max` (1 unidade por milestone; custo incremental ~$0,25–0,75 vs opus, desprezível perto do ganho de um ROADMAP melhor); (2) **`plan-slice` em slice `risk:high`** — auto-escalação `heavy → max` usando a mesma checagem de ROADMAP do risk radar gate (reason `risk-escalation:high`); (3) **recovery de `context_overflow`** — a escada de retry agora sobe `standard → heavy → max`; se já era `max`, para e surfaceia ao usuário; (4) **`tier: max`** explícito no frontmatter de `T##-PLAN.md`. Os tiers `light`/`standard`/`heavy` permanecem Haiku/Sonnet/Opus — executor, reviewer, advocate, completer e memory não mudam. **Guard obrigatório:** `claude-fable-5` retorna HTTP 400 em `thinking: {type: "disabled"}` explícito (Opus 4.7/4.8 aceitam); sempre que o modelo resolvido for Fable 5, o orquestrador injeta `thinking: adaptive` no header do worker (ou omite a linha), ignorando o pref `thinking: disabled` da fase.

### Installer re-merge de hooks em upgrades
Instaladores (`install.sh`, `install.ps1`) copiavam `merge-settings.js` atualizado para `~/.claude/forge-settings.js` mas nunca o re-executavam. Usuários que ativaram a statusline antes da v0.7.0 ficavam com `settings.json` sem os hooks `SubagentStart/Stop` e `PreCompact/PostCompact` — o `last_heartbeat` em `auto-mode.json` só era bumpado pelo Bash do orquestrador (antes/depois do dispatch), então workers longos tripavam o stale check da statusline (15 min) e o indicador `AUTO` sumia durante a execução. Fix: após copiar `forge-settings.js`, ambos instaladores detectam via `node` se `statusLine.command` do `~/.claude/settings.json` contém `forge-statusline.js`; se sim, re-executam o `forge-settings.js` no próprio `settings.json`. `merge-settings.js` já é idempotente — só adiciona hooks faltando, preserva todas as outras chaves. Garante que `/forge-update` sempre sincronize hooks mesmo quando o usuário nunca toggla a statusline.

### IDs timestamp para milestones e tasks soltas (M001)
Milestones e tasks soltas (`/forge-task`) usam IDs no formato `M-<YYYYMMDDHHMMSS>-<slug>` e `T-<YYYYMMDDHHMMSS>-<slug>` respectivamente (ex.: `M-20260522101500-pagamentos`). O timestamp UTC de 14 dígitos é a chave primária — única, ordenável por criação, sem colisão entre branches paralelos. O slug é cosmético (lowercase, hífens, ≤24 chars) e ignorado nas comparações. Slices `S##` e tasks internas `T##` permanecem sequenciais — são entidades de dono único dentro de um milestone, sem risco de colisão. Toda lógica de ID está centralizada em `scripts/forge-ids.js` (13 exports: `nowTimestamp`, `slugify`, `makeMilestoneId`, `makeTaskId`, `nextSequentialMilestoneId`, `nextSequentialTaskId`, `classify`, `isValid`, `prefixGlob`, `entityKind`, `readIdFormat`, `resolveMilestoneId`, `resolveTaskId`) — zero regex de ID espalhado no codebase. A CLI do módulo aceita `--new-milestone`, `--new-task`, `--classify`, `--slugify`, `--format`, `--cwd`. **Formato de geração é configurável** via pref `ids.format: timestamp | sequential` (default `timestamp`; ver `forge-agent-prefs.md § ID Settings`): `sequential` reativa o formato legado `M00N`/`TASK-00N` (max+1 varrendo `.gsd/milestones/`+`.gsd/archive/` e `.gsd/tasks/`) para quem prefere IDs curtos — com a ressalva documentada de que reintroduz o risco de colisão entre branches paralelos. Resolução: flag `--format` > pref (cascata, último ganha) > default. Leitura aceita ambos os formatos sempre, detectados por prefixo. **Retrocompat:** IDs legados `M###` e `TASK-###` continuam válidos para leitura, `--resume` e `/forge-explain`. Motivação: eliminar a colisão de `M006`/`M006` entre devs em branches paralelos — problema que o esquema sequencial não pode resolver sem coordenação central.

### Review dialético — dois agentes se confrontam, humano arbitra
Inspirado no copilot-review do GitHub, mas reformulado como **debate**: em vez de um agente despejando flags num SUMMARY que ninguém lê, dois agentes independentes se confrontam sobre o código e o humano só decide onde eles genuinamente discordam. **Challenger** = `forge-reviewer` (acha bugs/brechas, formula cada achado como objeção + pergunta). **Defender** = `forge-advocate` (assume ser o autor; refuta, concede ou marca `open` cada objeção). Uma rodada de réplica bounded (`review.rounds`, default 1) deixa o reviewer manter ou retirar cada objeção vendo a defesa. Resolução: `conceded`→**fix imediato** (dispatch `review-fix` ao `forge-executor`, só os itens concedidos, na branch do run ainda não integrada — `review.fix_conceded`, default true; sem re-review do fix para evitar ping-pong), `refuted+withdrawn`/`open+withdrawn`→sem ação, `*+maintained`/`refuted+maintained`→**aberta** (sobe ao humano).

**Boundary: per-slice.** O gate roda no orquestrador (skills `forge-auto`/`forge-next`) **antes de despachar `complete-slice`**, com a branch do run (`forge/{run}`) ainda não integrada (diff intacto — a integração é do operador, sempre depois do fim do loop). **Por que no orquestrador e não no `forge-completer`:** o completer tem `tools: Read, Write, Edit, Bash` — sem `Agent` nem `AskUserQuestion`. Não consegue despachar reviewer/advocate nem perguntar ao humano. (O `Agent("forge-reviewer")` que existia no step 4b do completer era código morto — removido; o completer agora só faz o pattern-scan determinístico e linka o `S##-REVIEW.md`.)

**Postura Ask + autonomia:** em `/forge-next` (interativo) cada objeção `aberta` vira `AskUserQuestion` ao vivo (`manter` / `refatorar` / `follow-up`). Em `/forge-auto` respeita `review.ask_in_auto`: `defer` (default) **não pausa no meio do loop** — marca abertas como `deferido → triagem no fim da milestone` e segue, honrando a AUTONOMY RULE; `pause` (opt-in) pergunta por slice mesmo no modo autônomo. **Defer não engole:** todo item deferido sobe ao operador na **triagem final da milestone** (`shared/forge-review.md § Step 9`) — gate que roda antes de despachar `complete-milestone` (antes do close-out/LEDGER/cleanup), apresenta digest + `AskUserQuestion` por item, despacha um `review-fix/{M###}-triage` para os `refatorar agora` e grava follow-ups em `.gsd/KNOWLEDGE.md § Review follow-ups`. É a **exceção sancionada à AUTONOMY RULE** (todas as slices já terminaram nesse ponto). O Final Report do forge-auto inclui o digest do review. O gate **nunca bloqueia** o `complete-slice` nem o `complete-milestone`; qualquer throw de `Agent()` é registrado e o loop prossegue.

Prefs em `review:` (`mode|style|rounds|ask_in_auto|fix_conceded`). `style: flags` reproduz o comportamento advisory legado (só challenger, sem debate). Spec autoritativa: `shared/forge-review.md` (boundary-agnostic — dois consumidores). Artefato: `S##-REVIEW.md` (o diálogo inteiro — objeção → defesa → réplica → resolução → correção/decisão — auditável; durável com a milestone, limpo por `milestone_cleanup`).

**Dois boundaries:** (1) per-slice — gate antes de `complete-slice` no branch não-mergeado, em `forge-auto`/`forge-next`. (2) **task solta** — `/forge-task` step 5.5 roda o mesmo confronto no diff da task (`git diff {START_SHA}..HEAD`), artefato `{TASK_ID}-REVIEW.md`, sempre `MODE = interactive` (o forge-task já é interativo). Ambos respeitam `review.style`; `flags` = single-pass legado em qualquer um dos dois.

### forge_isolation wired na ativação (antes era código órfão)
`scripts/forge-isolation.js` existia desde M004 mas **nenhum skill o invocava** — `forge_isolation.mode` nas prefs era ignorado e tudo rodava `shared` (a var `ISOLATION_MODE` no bootstrap do forge-auto nunca era atribuída). Agora: (1) **setup** roda na ativação de `forge-auto` (status `activate-new`/`resume`/`legacy` — nunca em `refuse`/`error`), no `## Isolation setup` do `forge-next` e antes do registro no `forge-task` — idempotente, e o mode resolvido é passado a `forge-runs.js --add --isolation-mode`; (2) workers recebem **isolation header** no prompt (`ISOLATION`/`BRANCH`/`CODE_DIR` — convenção em `shared/forge-dispatch.md § Isolation Header Convention`): código vive em `CODE_DIR` (worktree), artefatos `.gsd/**` ficam sempre no workspace original (registry/statusline dependem disso); (3) **cleanup** roda só no complete da milestone/task — pause/blocked preservam branch/worktree para resume; `branch` volta à default mantendo `forge/{id}` para PR, `worktree` só remove com `worktree_cleanup_on_complete: true` E working tree limpo — `cleanupWorktreeOne` faz dirty-check (`git status --porcelain`) antes do `--force`; worktree suja → `skipped (dirty)`, trabalho não commitado nunca é descartado (guard nascido do incidente de 2026-06-10). Se o setup falhar em TODOS os repos com mode != shared → STOP (rodar sem isolamento quando o operador configurou isolamento não é fallback aceitável). Fix acoplado: o regex de `readIsolationPrefs` usava `\Z` (inexistente em JS — vira `Z` literal), então um bloco `forge_isolation:` no fim do arquivo de prefs era silenciosamente ignorado; agora captura linhas indentadas. Regression guard na seção 9 do `forge-smoke.js`.

### forge-isolation ramifica de origin/<def> fresco, não da main local stale
Bug reportado por usuário (2026-06-17): um worktree `forge/M099` nasceu 13 commits atrás do remoto. Causa = pegadinha clássica do git: **ramificar nunca fala com o servidor** — `git worktree add ... <def>` / `git checkout -b` partem do ref **local**, e a `main` local estava parada num commit antigo porque ninguém rodara `git pull` nela. O `setupWorktreeOne` tinha dois furos somados: (a) o `git pull --ff-only` rodava no **checkout principal** (que estava noutra branch) com `catch {}` engolindo o erro — não atualizava `main`; (b) o worktree então nascia da `main` local stale, nem do `origin/main`. **Fix durável na fonte** (inverter a ordem — fetch antes, ramificar de origin depois): novo helper `fetchDefaultBranch(repoPath, def)` roda `git fetch origin <def>` (atualiza o cache remote-tracking sem tocar working tree, independe de qual branch o checkout está) + `git rev-parse --verify origin/<def>`, e retorna `{ ref: 'origin/<def>', fetched: true }`. `setupWorktreeOne` passa a ramificar de `origin/<def>` (campo `base` no resultado para auditoria); `setupBranchOne` faz `git checkout <def>` + `git merge --ff-only origin/<def>`. Fallback gracioso para o ref local quando não há remote `origin` (`gitHasOriginRemote`). Gateado por `auto_pull_main` (default `true`). Regression guard na seção 9 do `forge-smoke.js`: bare origin → clone → avança origin de um 2º checkout (a main local do clone fica stale) → setup com `auto_pull_main:true` deve produzir worktree com `base === 'origin/main'` contendo o commit que a main local não tinha.

### Multi-conta Claude — registro + troca via setup-token, statusline mostra a conta + uso
Suporte a múltiplas contas Claude para contornar o esgotamento de sessão (janela 5h / limite semanal). **Restrição arquitetural dura:** uma sessão do Claude Code **não troca a própria conta no meio** (`/login` mid-session fica preso em 401 — issues #15007/#33811/#60503). Trocar de conta = **relançar** o processo `claude`; o forge preserva estado em disco (`auto-mode.json`, `continue.md`, `STATE.md`), então o `/forge-auto` retoma do ponto exato ao relançar (restart de processo, não hot-swap). **Mecanismo (macOS-safe):** cada conta = um token longo do `claude setup-token` (`sk-ant-oat01-…`, ~1 ano), selecionado no launch via `CLAUDE_CODE_OAUTH_TOKEN` (precedência maior que o login do Keychain). Escolhido em vez de `CLAUDE_CONFIG_DIR` porque no macOS o item do Keychain é compartilhado (serviço fixo `Claude Code-credentials`) → perfis por config-dir não isolam credencial de forma confiável. **Engine:** `scripts/forge-accounts.js` — registro não-secreto em `~/.claude/forge-accounts.json` (nomes/metadados/ativo), tokens no **Keychain** (`forge-account-<nome>`, via `security`) com fallback `~/.claude/forge-accounts-tokens.json` chmod 0600 em Linux/Windows. CLI: `--add/--list/--current/--use/--launch-cmd/--token/--remove [--json]`. O token nunca entra no registro JSON; `--token <nome>` imprime o segredo em stdout de propósito (para `$( )` no comando de relançamento). **UX:** skill `/forge-accounts` (auto-suficiente) **+ wrapper de CLI** `bin/forge-accounts` instalado em `~/.local/bin` pelo `install.sh` (traduz subcomandos → flags: `forge-accounts add trabalho` → `node …/forge-accounts.js --add trabalho`). `forge-accounts add <nome>` é **um comando só**: roda o `claude setup-token`, captura o token da saída (stdout) automaticamente — `runSetupTokenSync` faz `spawnSync` com stdin+stderr herdados (login/browser funcionam) e stdout capturado, regex `sk-ant-oat01-…`, token nunca impresso. Precisa de TTY real → roda no **terminal do usuário**, nunca in-session (sem TTY + evita leak no transcript). `launchCommand` detecta o wrapper no PATH (`which forge-accounts`) e emite a forma curta `CLAUDE_CODE_OAUTH_TOKEN="$(forge-accounts token <nome>)"`, caindo pra forma `node <path>` se ausente (ex.: Windows, onde o wrapper bash não instala). **`use` é troca real, não impressão:** num TTY, `forge-accounts use <nome>` marca a conta como ativa e **lança o `claude`** com `FORGE_ACCOUNT`/`CLAUDE_CODE_OAUTH_TOKEN` setados (token via env, nunca em argv) — um comando, sem copiar/colar. Sem TTY (in-session/`!`/pipe) ou com `--print`, cai pra imprimir o comando de relançamento (não dá pra iniciar sessão de contexto não-interativo). Há também `rename <velho> <novo>` que move o token de slot no Keychain sem refazer `setup-token`. O handoff do `/forge-auto` apresenta `forge-accounts use {NEXT}` em vez da linha longa. **`use` abre nova janela quando faz sentido:** uma sessão rodando não troca a si mesma, então `use` chamado sem TTY (skill/chat) no macOS abre uma **nova janela do Terminal** via `osascript` já na conta — resumindo `/forge-auto` num projeto forge (`openNewTerminal`: launcher temp que busca o token ao vivo, nunca o grava em disco/AppleScript; auto-deleta; `exec claude`). `--new-window` força isso num TTY; `--print` só imprime. Fora do macOS sem TTY → `--print`. Pede permissão de Automação do macOS na 1ª vez. Override de teste: `FORGE_NEW_WINDOW_DRYRUN=1`. **Statusline:** mostra `👤 <nome>` quando a sessão foi lançada com `FORGE_ACCOUNT=<nome>`, ao lado do uso 5h/semana; e grava um bridge `forge-ratelimit-<session>.json` no tmpdir (o `/forge-auto` não lê o JSON da statusline) para o handoff por esgotamento (ver entrada seguinte, PR-B).

### Handoff de conta por esgotamento no /forge-auto
Fecha o loop da multi-conta: o `/forge-auto` reage ao esgotamento de janela trocando de conta sem perder trabalho. **Onde:** Step 7 (fronteira de unidade), **antes** do pause check (esgotamento é mais urgente que um pause enfileirado). **Detecção:** lê o bridge mais recente `forge-ratelimit-*.json` no tmpdir (≤120s = a sessão atual; a statusline do orquestrador renderiza continuamente durante o loop) e pega a janela mais apertada (5h **ou** semanal). Se `used >= accounts.handoff_threshold` (default 90) e `accounts.handoff_in_auto != off`, dispara o `## Account Handoff Procedure`. **Procedimento:** (1) checkpoint via `continue.md` (Continue-Here Protocol) + linha `status:handoff` em events.jsonl; (2) resolve a próxima conta via `forge-accounts --list --json` (candidata = `has_token` E `name != conta-atual`, preferindo mais `days_left`) e pega o comando exato com `--launch-cmd`; (3) desativa só este run (mesma mecânica do pause → para o loop, mas estado recuperável); (4) imprime instruções de relançamento (`CLAUDE_CODE_OAUTH_TOKEN=… claude` + `/forge-auto {RUN_ID}` que retoma sozinho); (5) push. **Sem alternativa registrada:** ainda faz checkpoint+pausa e instrui a registrar uma — nunca trava no 429. **Exceção sancionada à AUTONOMY RULE** (limite externo duro, não decisão de produto). **Gatilho secundário:** 429/quota-exhaustion no `Agent()` (não-transitório, depois do Retry Handler) roteia pro mesmo procedimento. **Nunca é hot-swap** — sempre relaunch; o resume por disco torna a troca transparente. Prefs em `accounts:` (`handoff_in_auto`, `handoff_threshold`) em `forge-agent-prefs.md § Accounts Settings`.

### forge-run — supervisor zero-touch de execução multi-conta
Fecha o ciclo da multi-conta: execução autônoma que **rotaciona contas sozinha** ao esgotar, sem o usuário abrir terminal ou digitar. **Por quê um supervisor externo:** uma sessão que esgota não consegue se reabrir (processo morto não relança a si mesmo) — só um processo fora do `claude` consegue lançar a próxima sessão na conta nova. `bin/forge-run` (instalado em `~/.local/bin`) é esse loop: (1) escolhe a conta mais descansada via `forge-accounts --next-account` (elegível = com token e fora de cooldown; cooldown rastreado em `.gsd/forge/account-cooldowns.json`); (2) roda `claude -p "/forge-auto" --dangerously-skip-permissions` (headless) com `FORGE_ACCOUNT`+`CLAUDE_CODE_OAUTH_TOKEN` setados (token via env, nunca argv); (3) ao sair, decide: **handoff** → marca cooldown + troca de conta + continua; **sem handoff** → para (milestone completa/bloqueio/erro). **Detecção de esgotamento — defesa dupla** (crítico: em headless a statusline NÃO renderiza, então o bridge de `rate_limits` não existe e o check proativo de 90% fica inerte ali): (a) `.gsd/forge/handoff-request.json` que o `/forge-auto` grava ao bater o limite e sair (Step 1b do Account Handoff Procedure); (b) fallback — o supervisor varre a saída do `claude` por `usage limit|rate limit|quota|429|529`. Quando o `resets_at` real é desconhecido, usa cooldown default de 5h, pra não repescolher a conta recém-esgotada (senão loop infinito). Se TODAS as contas estão em cooldown, dorme até o reset mais próximo e retoma. Teto anti-runaway: `--max` (default 200 sessões). Helpers no engine: `--next-account [--cooldowns F]` e `--mark-cooldown <acct> [--resets-at <epoch>] --cooldowns F`. Override `FORGE_ENGINE`/`FORGE_ACCOUNTS_REGISTRY` para dev/teste. **Limitação documentada:** em headless, gates que pedem input (raro: triagem final do milestone via AskUserQuestion) não conseguem perguntar — `review.ask_in_auto: defer` (default) evita asks no meio do loop; a triagem final fica deferida.

### forge-accounts shell-init — `claude` puro entra na conta ativa automaticamente
Lacuna identificada: a seleção de conta só acontece **no launch do processo** (uma sessão não troca a própria conta — ver entradas anteriores), então digitar `claude` puro caía no login padrão do Keychain, ignorando a conta marcada como ativa no registro. O usuário precisava sempre passar por `forge-accounts use` (que relança). Correção no padrão `direnv`/`nvm`/`zoxide`: o engine expõe `forge-accounts shell-init` (`--shell-init`) que **emite** uma função de shell `claude()` (zsh/bash); o instalador adiciona `eval "$(forge-accounts shell-init)"` ao rc do usuário (idempotente via marcador `forge-accounts shell-init`, detecta `$SHELL` → `~/.zshrc`|`~/.bashrc`|`~/.profile`). A função resolve conta+token numa **única** chamada `forge-accounts launch-prep [name]` (imprime `"<name> <token>"`, default quando sem arg) e injeta `FORGE_ACCOUNT`+`CLAUDE_CODE_OAUTH_TOKEN` **apenas naquela invocação** (token nunca vaza pro env do shell). **Guards** mantêm a função inerte quando não deve agir: `CLAUDE_CODE_OAUTH_TOKEN` já setado **sem** `--account` (respeita `forge-accounts use`/`forge-run`), `FORGE_NO_AUTO_ACCOUNT=1` (escape hatch por launch), ou `forge-accounts` ausente do PATH (cai no `claude` puro sem erro). A função chama o wrapper `forge-accounts` (no PATH), nunca caminhos `node` hardcoded — portável e sobrevive a `/forge-update`. **Por que não um alias ou edição manual do rc:** edição manual não é versionada, não passa pelo instalador e some em reinstalação/troca de máquina; o `shell-init` torna isso feature de primeira classe, mantida pelo `install.sh`/`install.ps1`.

### Multi-conta redesenhado — default vs launch, display por identidade, resume run-aware, cross-platform
Quatro problemas estruturais do multi-conta (que cresceu por acreção) foram corrigidos juntos:

**(1) `default` vs `launch` — terminais simultâneos em contas diferentes.** Antes `use` misturava "definir default global" + "lançar", então um 2º terminal noutra conta sobrescrevia o default. Agora separado: `forge-accounts default <nome>` seta o default persistente **sem lançar**; `use <nome>` = default+launch (compat); **`launch <nome>`** lança/abre numa conta **sem** tocar no default; e o shell-init aceita **`claude --account <nome>`** (extraído de `"$@"`, removido dos args repassados) para fixar UM terminal numa conta. Resultado: N terminais em N contas ao mesmo tempo, default global intacto. `launchOrEmit()` é o decisor compartilhado (print/new-window/in-place); `spawnClaudeOnAccount()` o spawn in-place.

**(2) Display por identidade real.** A statusline só mostrava `👤` com `FORGE_ACCOUNT` setado (launch manual = sem badge), e o Claude Code **não passa a conta logada** no JSON da statusline. Agora, sem `FORGE_ACCOUNT`, `accountBadge()` lê `~/.claude.json` (`oauthAccount.accountUuid`/`emailAddress`) e casa contra o registro (`matchAccount`, uuid > email) → `👤 <nome>`; sem match → `👤 <displayName|email> ⚠`. Leitura do arquivo de 110KB é **cacheada por (mtime claude.json, mtime registry)** — render normal faz só 2 `stat()`. Identidade é gravada por conta (`email`/`account_uuid`/`email_source`) via **`forge-accounts set-email <nome>`** (sem `--email` → captura a sessão atual; o usuário afirma estar naquela conta = seguro). **Captura automática por-render foi removida**: uma sessão lançada por token pode não reescrever `~/.claude.json`, então auto-capturar gravaria a identidade errada (provado em teste — `recordIdentity` tem guard anti-clobber, mas o caso de registry virgem ficava exposto). Captura é sempre explícita.

**(3) Resume run-aware (só reinicia auto se havia auto).** `openNewTerminal` forçava `claude "/forge-auto"` sempre que existia `.gsd/`. Agora `forgeAutoArgsFor(cwd)` consulta o registry de runs (`forge-runs.listActive`): **0 ativos → `claude` puro** (sessão normal); **1 ativo → `claude "/forge-auto <RUN_ID>"`** (retoma o run exato); **2+ → `claude` puro** (ambíguo, usuário escolhe). Vale para new-window **e** spawn in-place. `forge-runs` ganhou campo `account` por run (additivo) — passado pelo orquestrador via `--account "${FORGE_ACCOUNT:-}"`.

**(4) Cross-platform.** `openNewTerminal` despacha por `process.platform`: **darwin** osascript (Terminal/iTerm), **linux** `gnome-terminal`/`x-terminal-emulator`/`konsole`/`xterm` (primeiro no PATH via `firstOnPath`), **win32** `.cmd` temporário aberto por `wt.exe new-tab` (fallback `start`) — token buscado live no launcher, nunca em argv; auto-deleta. Shell-init no Windows: `--shell-init-pwsh` emite uma função PowerShell pro `$PROFILE` (mesmos guards + `--account`, remove o token no `finally`); `install.ps1` instala `bin/forge-accounts.cmd` (pass-through trivial — o **normalizador de subcomando no engine**, `normalizeSubcommandArgv`, aceita `forge-accounts <sub> <name>` sem tradução em batch) num dir do PATH e adiciona o hook `Invoke-Expression (& forge-accounts shell-init-pwsh | Out-String)` ao `$PROFILE` (idempotente). **Regra do `\f`:** o bloco novo no `install.ps1` usa `Join-Path` em todo path que envolve `forge*` para nunca emitir um literal `\f`. Regression guards na Section 16 do `forge-smoke.js`.

### Injeção de token via `ANTHROPIC_AUTH_TOKEN` (corrige `CLAUDE_CODE_OAUTH_TOKEN` ignorado)
**Correção de premissa.** As entradas anteriores de multi-conta afirmam que o token do `claude setup-token` é selecionado no launch via `CLAUDE_CODE_OAUTH_TOKEN`, "com precedência maior que o login do Keychain". **Isso está errado no Claude Code ≥2.1.x** e foi a causa de um `401 Invalid credentials → Please run /login` reportado em 2026-06-15. Verificação empírica (`claude -p`, sem nenhuma credencial de precedência maior configurada — zero `ANTHROPIC_*`, zero `apiKeyHelper`):

- `CLAUDE_CODE_OAUTH_TOKEN` **inválido** + login do Keychain válido → autentica via Keychain (token ignorado). O token só passa a valer quando **não há** login de Keychain (`/logout`).
- Como o item do Keychain no macOS é **compartilhado** (`Claude Code-credentials`, serviço fixo), toda sessão rodava na conta logada — o switch por conta era **ilusório**. Quando esse login (expiry ~24h) ficava stale → `401 → /login`, e o token válido nunca era usado como fallback.

**Fix:** todos os caminhos de launch passam a injetar o token via **`ANTHROPIC_AUTH_TOKEN`** (auth-precedence **item 2**, acima do Keychain **item 6** *e* acima do `CLAUDE_CODE_OAUTH_TOKEN` item 5). Verificado: `ANTHROPIC_AUTH_TOKEN` inválido + Keychain válido → **401** (o token é consultado primeiro); token válido + Keychain presente → sucesso, **sem precisar deslogar**. O setup-token `sk-ant-oat01-…` é um Bearer token aceito como `ANTHROPIC_AUTH_TOKEN`. Vantagens sobre a alternativa "logout → token-only": (a) não exige `/logout`, (b) não quebra se o usuário rodar `/login`, (c) launches que bypassam a função Forge (extensão de IDE, ícone do app, Spotlight) **caem no Keychain ainda autenticados** em vez de hard-fail. Constante única `TOKEN_ENV` em `scripts/forge-accounts.js` controla o nome da env var em todos os emissores (`launchCommand`, `openNewTerminal` darwin/linux/win, `shellInit`, `shellInitPwsh`, `spawnClaudeOnAccount`) + `bin/forge-run`. O guard da função shell agora respeita `ANTHROPIC_AUTH_TOKEN` pré-setado (cobre `use`/`forge-run` e um gateway próprio do usuário). Regression guard na Section 16 do `forge-smoke.js` (todo launch path injeta `ANTHROPIC_AUTH_TOKEN`, nunca `CLAUDE_CODE_OAUTH_TOKEN`). **Ressalvas a validar em sessão interativa real:** (1) billing — o `oat01` é token de assinatura, então o uso deve continuar na assinatura, mas confirme que não vira cobrança API avulsa; (2) a statusline de uso 5h/semanal (que alimenta o handoff-por-esgotamento do `/forge-auto`) pode não vir sob `ANTHROPIC_AUTH_TOKEN` — afeta só essa feature, não o switch. **Reportar à Anthropic via `/feedback`:** os docs dizem que `CLAUDE_CODE_OAUTH_TOKEN` (item 5) deveria vencer o Keychain (item 6), mas empiricamente não vence.

### forge-sweep model-invocable ao fim de ciclo (removido disable-model-invocation)
O `forge-sweep` (criado em v1.16.0 com `disable-model-invocation: true` por ser destrutivo) obrigava o usuário a digitar `/forge-sweep --apply` explicitamente — mesmo depois do trabalho já validado e do orquestrador ter anunciado o sweep como próxima etapa. Atrito sem ganho: o gate de validação humana já aconteceu na conversa. Mudança (v1.36.0): removido o flag → a skill é **model-invocable**. Nova seção `## Invocation policy` no `SKILL.md` codifica a regra: o orquestrador só invoca o sweep **ao fim de um milestone/task, após o humano validar o trabalho entregue** (sem frase mágica — o feedback positivo na conversa é o go-ahead); nunca mid-task, em planning ou especulativamente. Fluxo recomendado: invocar **direto com `--apply`** (Step 3 sempre imprime o preview antes de qualquer escrita), e o popup `AskUserQuestion` do Step 5 vira o **único** gate final (um sim/não, lembrete pro dev distraído) — a etapa de "redigite com `--apply`" é eliminada no fluxo de fim de ciclo. **Fallback risk-aware:** NÃO auto-aplicar (cai pra dry-run + autorização explícita) quando o preview expõe risco específico — entry de AUTO-MEMORY flagged `review`, dir de milestone/task pulado por falta de entry no `LEDGER.md`, fase ativa no `STATE.md`, ou working tree sujo. A destrutividade agora é guardada pelo gate conversacional + popup in-skill + fallback, não por bloquear a invocação do modelo. Escopo daquela alteração: só o `forge-sweep`. Correção histórica (#368): `forge-auto`, `forge-task` e `forge-new-milestone` já estavam sem a flag desde `c5fb570`; a afirmação anterior de que a mantinham estava incorreta. A restrição atual de cada skill deve ser conferida no [inventário de invocação](skill-invocation-policy.md), sem inferi-la deste registro.

### Effort dinâmico por complexidade da task (eixo independente do tier)
Antes o `effort` era **estático por fase**: vinha do frontmatter do agente (`forge-executor: low`, agentes Opus: `medium`) com override por `unit_type` em `PREFS.effort`. O `tier`/modelo já era dinâmico (`complexity:`/`tier:` no frontmatter, risk escalation), mas o effort não acompanhava — uma task complexa ganhava modelo melhor sem mais raciocínio. Agora o `effort` é resolvido dinamicamente num passo **Effort Resolution (step 1.55)** que espelha o Tier Resolution e roda logo depois dele (precisa do `$MODEL_ID` para o clamp). É um **eixo dedicado e independente**: `tier:` escolhe *qual modelo*, `effort:` escolhe *o quão fundo ele pensa*. O `forge-planner` julga a complexidade e emite `effort: low|medium|high|xhigh|max` (escala ordenada) no frontmatter de cada `T##-PLAN.md`, ao lado de `tier:`. **Algoritmo (4 passos, precedência):** (1) default por fase de `PREFS.effort`; (2) override de frontmatter `effort:` (execute-task) — `frontmatter-effort:<val>`; (3) risk escalation sync — `plan-slice` em slice `risk:high` (tier já escalado a `max`) sobe effort a `max`; (4) **clamp por capacidade do modelo** — `haiku`/`sonnet` (light/standard) limitam em `medium`, `opus`/`fable` (heavy/max) liberam a escala toda. **Consequência do clamp:** para uma task *rodar* em `high`+, ela precisa estar num tier `heavy`/`max` — setar `effort: xhigh` numa task `standard` (sonnet) é rebaixado a `medium` silenciosamente (registrado como `|clamped:model-cap`). O clamp previne HTTP 400 (Sonnet não aceita `high`+) e config desperdiçada. O evento `dispatch` em `events.jsonl` ganhou os campos `effort` e `effort_reason` (additivo — readers S03 ignoram). Spec canônica: `shared/forge-dispatch.md § Effort Resolution`; guidance do planner: `agents/forge-planner.md § Effort & Tier Hints`; prefs: `forge-agent-prefs.md § Effort Settings`. Regression guard na Section 17 do `forge-smoke.js` (22 asserts: blocos presentes, clamp comportamental, naive resolver removido).

### Indicador de uso 5h/semanal recuperado sob `ANTHROPIC_AUTH_TOKEN` (poll dos headers `unified-*`)
Quando a sessão é lançada com `ANTHROPIC_AUTH_TOKEN` (caminho multi-conta), o Claude Code autentica pelo token e **não popula o campo `rate_limits` da statusline** — as barras ⏱/📅 somem e o handoff proativo por esgotamento fica cego (observação empírica nossa; nenhuma fonte da comunidade documenta — vale `/feedback`). O dado, porém, é alcançável: uma chamada `POST /v1/messages max_tokens:1` com o token `oat01` (via `Authorization: Bearer` + `anthropic-beta: oauth-2025-04-20`) retorna os headers `anthropic-ratelimit-unified-{5h,7d}-{utilization,reset,status}` (janelas da assinatura, account-wide). Verificado: o endpoint dedicado `GET /api/oauth/usage` (custo zero) **não** serve ao setup-token — exige scope `user:profile` que o `oat01` inference-only não tem (403) — então o scrape de header via `/v1/messages` (~9 tokens) é o único método viável pro nosso tipo de token. **Componentes:** (1) `scripts/forge-usage-poll.js` — exporta `fetchUsage(token)`, lê os headers, grava o bridge `forge-ratelimit-<session>.json` (mesmo formato que o orquestrador já consome); self-throttle com **cadência adaptativa** keyed na última utilização (<50% → 15min, 50–70% → 5min, ≥70% → 2min). (2) `forge-statusline.js` — quando `d.rate_limits` falta, **lê** o bridge (≤15min) como fallback; **gate de display em 70%** (só mostra quando 5h OU 7d ≥70%); e **dispara o poll** (detached, throttle ~100s por mtime) a cada render — a statusline é o gatilho confiável em sessão interativa. (3) `forge-hook.js` — dispara o poll no `PostToolUse` (matcher `Agent`), cobrindo o headless do `forge-auto` onde a statusline não renderiza. **Atribuição por-sessão é impossível** (confirmado: `/usage`, headers e endpoint são todos account-wide; feature request fechada como *not planned*) — por isso o bridge é account-wide. **Eficiência testada:** `GET /v1/models` e requests malformados (400) **não** carregam os headers `unified-*`; só inferência bem-sucedida — não há método custo-zero pro setup-token. Regression guard na Section 18 do `forge-smoke.js`.

### Dashboard multi-conta + handoff por folga real (`forge-usage.js`, `--by-usage`)
Pra "usar todas as contas" sem desperdício, faltava ver a folga de cada uma. (1) `scripts/forge-usage.js` — pega o token de cada conta registrada (via `forge-accounts --token`) e imprime a tabela 5h/7d ordenada por folga semanal, marcando a recomendada; `--json` pro consumo por máquina. ~9 tokens por conta polada, on-demand. (2) `forge-accounts.js` ganhou `nextAccountByUsage()` async + flag `--next-account --by-usage` — entre as contas elegíveis (fora de cooldown), escolhe a de **menor utilização 7d real** (polada via `fetchUsage`), com fallback total pro `nextAccount()` (cooldown/most-rested) em qualquer falha (módulo ausente, polls falham, ≤1 elegível) — nunca regride. O `bin/forge-run` passou a usar `--by-usage`, tornando o handoff mwtelles→conta-mais-folgada automático. O comentário do `nextAccount` já antecipava isso ("Headroom can't be queried live outside a session... so we approximate") — agora com `fetchUsage` a folga é consultável de verdade.

### Plan gate interativo — conduct de lapidação no orquestrador (M002)
O handshake interativo de aprovação de planos vive no **orquestrador/skill** (Approach A, LOCKED) — estendendo o plan-check gate existente que já roda no contexto principal na boundary `plan-slice → first execute-task`. O `forge-planner` continua **decompositor batch puro**: sem `EnterPlanMode`/`ExitPlanMode`, sem mode-branching interno. Preserva o invariante "worker stateless, orquestrador conduz o humano". **Mecânica:** preview do plano (arquivo em disco) → cada `warn`/`fail` do `forge-plan-checker` vira `AskUserQuestion` acionável (manter / corrigir-no-ato / deferir) → usuário pode editar o `*-PLAN.md` diretamente em disco (modelo "edição livre"); orquestrador relê + re-valida via `scripts/forge-must-haves.js` (erro de schema = mais um finding; **no-op em planos legacy do forge-task**) → handshake de aprovação único ao final. **Contrato compartilhado:** `shared/forge-plan-gate.md` (boundary-agnóstico, dois consumidores: `forge-task` Step 4 e `forge-next` plan-check gate), espelhando `shared/forge-review.md`. **Pref:**
```yaml
plan_gate:
  interactive: always   # always | auto | off   (default: always)
  ask_in_auto: defer    # defer | off
```
Separada de `plan_check:` (que controla o scoring advisory). `interactive: auto` = conduz só com `warn`/`fail`; `off` = batch atual mesmo em interativo. **Degradação:** `forge-auto` **nunca** conduz o handshake — degrada para batch advisory, independente de `plan_gate.interactive`. `ask_in_auto: defer` é o guard explícito (AUTONOMY RULE intocada). Regression guard no `forge-smoke.js` (S04).

### Fix real $MODEL_ID/tier_models via mapa ID→alias (M004 S02)
A entrada "Tier-only model routing (M002 S04)" acima descrevia uma promessa que nunca foi cumprida em runtime: o `$MODEL_ID` resolvido pela Tier Resolution era um ID completo (ex.: `claude-opus-4-8[1m]`), mas o dispatch chamava `Agent()` **sem o param `model:`** — a tool só aceita os quatro aliases curtos (`haiku|sonnet|opus|fable`), nunca um ID completo, então passar o ID direto teria quebrado a chamada. Resultado prático: editar `tier_models.<tier>` nas prefs não mudava nada — cada worker sempre rodava no `model:` default do próprio frontmatter do agente, silenciosamente. Fix (M004 S02): `scripts/forge-model-alias.js` — mapa canônico único, `modelToAlias(id)` — traduz o ID resolvido para o alias correspondente via substring match em ordem `fable → haiku → sonnet → opus` (o sufixo `[1m]` não precisa de tratamento especial, o substring ainda casa a base do nome). Os skills do loop (`forge-auto`, `forge-next`) agora chamam `Agent(model: <alias>)` com o alias traduzido, nunca o ID cru. **Degradação documentada:** quando `tier_models.<tier>` aponta para um ID que o mapa não reconhece, `modelToAlias` retorna `{ alias: null, mapped: false }`; o orquestrador **omite** o param `model:` (cai para o default do frontmatter do agente invocado) e registra um warning — nunca repassa o ID não mapeado para `Agent()`. O mesmo mapa é reusado por S04 (override do advocate). Fonte canônica única — `shared/forge-tiers.md` e `shared/forge-dispatch.md` apenas descrevem e referenciam o helper, sem reimplementar a tabela em markdown. Com esse fix, a frase "Operador re-roteia um tier inteiro editando `tier_models.<tier>` ... zero mudanças de código" (entrada acima) passa a ser factual — o alias resolvido é o que efetivamente chega ao `Agent()`.

### Challenger Gemini via Antigravity CLI (`agy`) — segundo engine do adapter xllm
O review dialético ganhou um terceiro challenger: `review.challenger: gemini` roteia challenge + rebuttal pelo mesmo `scripts/forge-xllm.js`, agora com `--engine codex|agy` (default `codex` — zero mudança para quem já usa). O engine `agy` invoca `agy --print` headless com quirks empiricamente verificados (agy 1.0.16, 2026-07-15): (1) **stdin DEVE ser `ignore`** — com stdin em pipe aberto não-TTY o agy trava para sempre (foi a causa de dois hangs nos probes); (2) **prompt via arquivo temp** — `-p` só aceita o valor inline no argv e o CreateProcess do Windows capa a command line em ~32K chars (um diff de slice não cabe); como o print mode do agy roda o agente completo (com tools de leitura), o adapter grava o prompt inteiro num tmpfile e passa só uma instrução curta "Read the file at <path>..." no argv; (3) **`--sandbox`** sempre (print mode é agêntico, diferente do `codex exec` inference-only); (4) sem `-o`/`--output-schema` — a resposta é raspada do stdout (que pode conter narração de steps antes do JSON final; `extractLastJsonBlock` já cobre) e um **stdout vazio com exit 0** (issue conhecida de non-TTY upstream) vira throw → exit 2 → fallback pro `forge-reviewer` Claude com evento `review-challenger-fallback`/`gemini-exit-nonzero`; (5) `--print-timeout <t>s` do próprio agy dispara primeiro; o spawnSync mata com +5s de grace. **Auth:** keyring silencioso do login Antigravity (refresh automático) ou `GEMINI_API_KEY`/`ANTIGRAVITY_API_KEY` — o adapter nunca recebe credencial. **Modelos por label com espaços** (`agy models`, ex.: `"Gemini 3.1 Pro (High)"`): o reader de `challenger_model` no Step 0 do `shared/forge-review.md` passou de `(\S+)` para captura até fim-de-linha com strip de aspas e de comentário `#` (de quebra corrigiu o bug latente em que o `challenger_model:` vazio com comentário inline do template capturava `#` como modelo), e os Steps 2/4 expandem `--model "$CHALLENGER_MODEL"` sempre quotado. Precedência `engine: workflow` generalizada: qualquer `challenger != claude` força `engine: agents`. Mock cross-platform para smoke: `FORGE_XLLM_AGY_BIN` (um `.js` é lançado com o Node atual) — diferente do mock codex (shell POSIX), os cenários agy passam também no Windows.

### Baseline Opus 5 (tier heavy) — drop-in no preço do 4.8, guard de thinking estendido
Com o lançamento do Claude Opus 5 (`claude-opus-5`, $5/$25 por MTok — mesmo preço do Opus 4.8, Fable 5 segue exatamente 2x), o tier `heavy` e os agentes Opus (planner, discusser, researcher) migraram de `claude-opus-4-8[1m]` para `claude-opus-5`. **Sem sufixo `[1m]`:** no Opus 5 o contexto de 1M é o default e o máximo do modelo — o ID cru já entrega 1M. O probe dos instaladores agora testa `claude-opus-5` e, em conta sem acesso, faz downgrade dos frontmatters para `claude-opus-4-8[1m]` (baseline anterior). **Guard de thinking estendido (fonte única em `scripts/forge-dispatch-resolve.js` → `thinking_header`):** além do guard do Fable (`thinking: disabled` explícito → HTTP 400 em qualquer effort), o Opus 5 tem thinking ligado por default e só aceita `disabled` com effort `high` ou menor — `disabled` + `xhigh`/`max` retorna HTTP 400. O resolver emite `thinking_header: adaptive` quando o modelo é `claude-fable-5` (sempre) ou `claude-opus-5` com effort resolvido `xhigh`/`max`; com effort ≤ `high` o pref da fase é honrado. O clamp de effort não muda: `claude-opus*` continua liberando a escala completa (`low`→`max`), e o Opus 5 suporta os cinco níveis. Escalação de `context_overflow` (`standard → heavy → max`) agora sobe para Opus 5 antes do Fable. Tests: 2 casos novos em `forge-dispatch-resolve.test.js` (xhigh força adaptive; high honra o pref).

### Rota inerte deixa de depender de narração (TASK-021)
Uma slice inteira podia cair do sidecar para Claude sem que nada além de **uma linha de log** registrasse — caso medido: `lookchina` M127/S03, quatro tasks roteadas para `gpt-5.6-terra` rodaram **4/4 em Claude** por `sidecar-code-dir-undeclared`. O harness tinha imprimido o `hint` com o conserto exato (`repo: freyr`) e a narração da sessão o substituiu por "bug de tooling da frota". **A lição não é que faltava um check — é que o check certo rodou e a narração passou por cima.** Por isso a correção põe a verdade num artefato que o modelo não redige: `scripts/forge-route-audit.js` deriva do `events.jsonl` e escreve ele mesmo a seção `## Route` no `S##-SUMMARY.md`; o `forge-completer` só **invoca** (sub-step 1.85), no molde do `forge-verifier.js`. **Drift por dois sinais** (evento `worker-engine-fallback` **ou** `engine_final != engine_attempted[0]`) porque o cross-engine chain walk troca de engine **sem** emitir evento — ancorar só no fallback perderia a classe inteira. Agregação por chave **composta** `${milestone}|${slice}|${unit}` aplicada **depois** do filtro estrito (`execute-task/T01` sozinho ocorre 12× no log deste repo, cruzando milestones), com `RUN_ID` aceito como **alias** da milestone via `forge-runs.listAll` — sem isso um dispatch gravado como `RUN_ID` e seu fallback gravado como `{M###}` viram duas unidades. Normalizador próprio (`{codex,gpt}→codex`, ausente→`undefined`): herdar o `eventEngine` vizinho, que faz ausente→`claude`, inventaria drift em toda milestone anterior aos campos aditivos. Seção **sempre** emitida, inclusive limpa — silêncio é indistinguível de detector quebrado, que é o defeito de origem. Advisory absoluto: exit 0 sempre. O evento `worker-engine-fallback` ganhou o campo `hint`; **tabela estática `reason → hint` é proibida** (o `hintFor` depende de `declared_repo`/`repos_touched`, então tabela seria verdade model-authored recompilada). **Achado do review que quase escapou:** o `hint` nasceria permanentemente vazio — `$CODE_DIR_HINT` é atribuído num fence do Bash e lido em outro, onde shell state não existe mais (mesma pegadinha do `auto-mode started_at`), e a Branch D nunca o atribuía; corrigido com carrier em disco e **provado em duas invocações separadas**, não por leitura. Sem esse achado a task teria entregue a própria patologia que combate.

### Endereço de run (`run → root → projeto → repo`) + `.gsd/STATE.md` rebaixado a projeção gerada (M-20260802185210-workspace-root-forge/S06)
Uma run deixava de ter identidade além do `cwd`: duas runs no mesmo projeto em branches diferentes eram distinguíveis só pelo acidente de dois nomes de arquivo — nenhum campo do `RunRecord` registrava branch, root ou projeto. `scripts/forge-run-address.js` resolve a cadeia completa `run → root → projeto → repo`, **byte-idêntica de qualquer cwd** (registry-first lookup, cwd como fallback só onde o registry não responde), com cada perna carregando `{path, name, source, reason}` — `source` distingue um fato gravado de um derivado, e cada degradação usa uma razão nomeada (9 ao todo, `null` incluído) em vez de inventar um valor. Os três campos novos (`branch`/`root`/`project`) em `scripts/forge-runs.js` são **aditivos por leitura**, não por migração: o default `null` é aplicado em `get()`/`listAll()` via `withAddressDefaults`, os 7 registros vivos nunca são reescritos, e `null` (não `undefined`) porque `undefined` some no `JSON.stringify` e um consumidor não distinguiria "sem valor" de "campo ausente". `skills/forge-auto/SKILL.md` e `skills/forge-task/SKILL.md` gravam `--branch` **lido de volta** do resultado do isolation setup, nunca derivado como `forge/{id}` — uma string derivada nomeia um branch que pode não existir sempre que `branch_pattern` diverge do default. Paridade Swift: `Run` em `Models.swift` decodifica os três campos opcionais via `Codable` sintetizado (chave ausente vira `nil`), sem introduzir constante compartilhada JS↔Swift — são nomes de propriedade estruturais, não um literal a fixar em `forge-app-workspace-marker.test.js`.

Em paralelo, `.gsd/STATE.md` (raiz) deixou de ser documentado como "single source of truth" nos 8 pontos medidos onde essa instrução sobrevivia (não só os 3 que o ROADMAP citava) — ele é, desde `forge-dashboard.js`, uma **projeção gerada sob lock**; quem grava é `scripts/forge-dashboard.js`, e o registro por-run vive em `M###-STATE.md` (`shared/forge-state.md` §1, que **permanece correto e não foi tocado** — a revogação é sobre o STATE.md da raiz, não sobre o state por-run). **O achado que governa a metade documental:** o critério de demo do ROADMAP (`grep -rn "single source of truth"` não deveria achar nada referido a STATE.md) já estava **verde antes de qualquer trabalho**, porque o `grep` deste shell é uma função sobre `ugrep --ignore-files`, que honra `.gitignore` — e `.gitignore` lista `CLAUDE.md`, o arquivo exato que carregava a afirmação. Só `/usr/bin/grep` ou um argumento de arquivo explícito o alcança. Por isso a aceitação de S06 não é um `grep` de linha de comando: é `scripts/forge-doc-claims.js`, um scanner em processo (`fs`, zero shell-out) com piso anti-silêncio (`scanned === 0` é falha, não passe limpo) e mordida provada em ambas as direções — amarrado à suíte de aceitação (`forge-smoke.js` Seção 88) para que a revogação não possa ser desfeita em silêncio por uma edição futura.

- **Baselines medidas neste fechamento (nunca afirmadas):** `node scripts/run-tests.js` → 75 suítes; `node scripts/forge-smoke.js` → 2006 passed / 0 failed / 6 skipped; `cd app && swift build && swift run ForgeKitTests` → 401 passed.

### Estratificação aditiva do `.gsd/` — truncagem falante, guard direcional de schema, índice por arquivo-fonte (M-20260803205433, PR 1)
O `.gsd/` de um projeto grande serve dois consumidores incompatíveis — dispatch (budget de 1,5–3k tokens, truncava em silêncio) e investigação (quer detalhe, abre dezenas de arquivos para localizar um assunto) — e esta milestone é a primeira de duas PRs deliberadamente separadas por serem 100% aditivas: nenhum formato de dado muda, `SCHEMA-VERSION` não é bumpado, quem instala e não faz mais nada não vê nada quebrar. **S01** consertou os **dois** truncadores reais (achado da discuss — o alvo original era um só): `truncateChars`/`boundStandards`/`truncateContext` em `scripts/forge-prompt.js` (render Claude) e `truncateAtSectionBoundary` em `scripts/forge-tokens.js` (sidecar/CLI) agora emitem um marcador que diz quanto foi cortado e aponta o arquivo/seção para reler o resto, cobrado do mesmo budget que protege (reserva derivada do pior caso de dígitos, não constante fixa — nunca estoura a alocação que existe para respeitar); `shared/forge-dispatch.md § Budgeted Section Injection` foi corrigida para nomear as duas escadas de degradação separadamente, porque uma frase única contradizia uma das duas implementações. Junto veio `scripts/forge-schema-guard.js` — seam direcional (major do dado vs major entendido pela tooling, não igualdade exata) fiado nos 4 leitores do fragment store (`forge-projection.js`, `forge-ledger.js`, `forge-decisions.js`, `forge-memory.js`): fail-open na leitura nos três estados do stamp (ausente, ilegível, ou lixo legível — todos passam limpo; major ≤ entendido também), warn ALTO + resultado parcial quando o dado está à frente, e **duas** condições de recusa de escrita (exit ≠ 0): dado à frente, e stamp presente mas **ilegível** (a segunda veio do dogfood da PR #70 — ver adiante) — o dado é empurrado pelo SVN, o código só chega via `/forge-update`, então o guard só protege se instalado antes do formato mudar. **S02** entregou `scripts/forge-memory-index.js`, um índice `arquivo-fonte → fatos` derivado de `.gsd/memory/*.md`, gerado sob demanda (`--write`) e **nunca injetado** em prompt/template/budget (246 entradas ≈ 2,5k tokens não caberiam no budget de 3.000 do `§ Asset Map`) — cada render carrega uma seção "Cobertura e descarte" incondicional que enumera citações resolvidas/não-resolvidas por motivo e fatos sem citação, porque um gate que não enumera é gate inerte (precedente medido neste repo: Layer 3 do `forge-doctor` acusava 3 corretos e deixava passar o único versionado). O review dialético (challenger codex, família oposta à autoria 100% claude, resolvido por `review.challenger: auto`) levantou 12 objeções nas duas slices — 8 concedidas e corrigidas no branch, 1 refutada e retirada, e as 3 restantes ficaram abertas até a triagem de fim de milestone, todas resolvidas com "refatorar agora" e aplicadas num único commit de fechamento: catch do lazy loader do guard estreitado para só engolir `MODULE_NOT_FOUND` do próprio módulo (o fail-open de `assertWrite` foi preservado ali, marcado com comentário `SCOPE BOUNDARY` nos 4 sites — não era a mesma decisão; **essa preservação foi revista e parcialmente revertida no dogfood da PR #70**, ver o parágrafo seguinte), reserva de `truncateAtSectionBoundary` invertida para sempre reservar o marcador curto e promover para o marcador com ponteiro só se couber (3→7 seções inteiras retidas no fixture), e a contenção de path do índice trocada de comparação léxica para `realpath` real-vs-real (comparar real contra raiz léxica quebraria worktrees — este repo roda de um).

**Correção do dogfood da PR #70 — stamp ilegível fecha a escrita.** O mantenedor mostrou que `.gsd/SCHEMA-VERSION` criado como **diretório** fazia toda escrita do fragment store passar com exit 0 e arquivo em disco: o guard estava inerte exatamente no caso que ele existe para pegar. O `catch` de `assertWrite` que o comentário `SCOPE BOUNDARY` protegia **nunca foi o conserto** — era inalcançável, porque `readSchemaVersion` engolia o `EISDIR` em `null` e `checkSchemaDirection` lia esse `null` como `ahead:false`; consertar o catch teria produzido um gate verde inerte (a patologia da TASK-021, de novo). A informação agora **nasce** onde o errno é visível — `readSchemaVersionDetailed(cwd)` → `{ value, unreadable, errno }` em `scripts/forge-migrate.js`, com a regra `ENOENT` = ausente / qualquer outro errno = ilegível (medida em win32 e POSIX) — e **sobrevive** aos dois pontos de colapso até `assertWrite`, que recusa nomeando o errno e **sem alegar direção** (mensagem própria: reusar `formatSchemaWarning` produziria "o dado (null) está à frente", afirmação sobre um fato que ninguém mediu). Regra durável: **stamp que não pôde ser lido não é evidência de segurança em direção nenhuma** — recusa. Ausente e presente-mas-lixo continuam escrevendo, e a **leitura não mudou em nenhum dos três estados**: a assimetria read/write é o desenho, não um descuido. Provado pela repro do mantenedor invertida em gate (Section 8 das duas suítes do guard + Section 90 (e2) do smoke), cada assert novo verificado falhando com o fix revertido.

### Agrupar época, empacotar o comando, medir antes de limpar (M-20260804003633, PR 2)
Onde a PR 1 foi 100% aditiva, a **PR 2 é a fatia mutante** — e por isso a diferença mais importante entre as duas entradas é que esta é **breaking**. O formato de fragmento passa a ter um container agrupado por época selada (`scripts/forge-epoch.js` deriva `YYYY-QN`, época selada e wrapper dir **do conteúdo do store em runtime** — sem data de corte, sem constante de threshold; `scripts/forge-grouped-file.js` serializa/parseia o container com payload trafegando como `Buffer`, nunca decodificado, para que CRLF, BOM e ausência de newline final sobrevivam ao round-trip, e um membro cujo payload contenha o delimitador seja **recusado e nomeado** em vez de escapado ou truncado). Os **4 leitores do fragment store aprenderam o formato no mesmo slice** (D8: `forge-ledger.js`, `forge-decisions.js`, `forge-memory.js`, e `forge-projection.js`/`forge-memory-index.js` via o acessor `readFragmentText(cwd, entry)` no lugar de `fs.readFileSync(entry.path)`) — leitor que viaja depois do formato é perda de dado no intervalo. `CURRENT_SCHEMA` foi para `fragment-store@2.0.0` **no mesmo commit** que tornou o formato escrevível (D7, commit `0e62d47`), deliberadamente, para que o guard direcional entregue pela PR 1 **dispare** em vez de ficar decorativo: o dado é empurrado sozinho pelo VCS e o código só chega por `/forge-update`, então quem receber dado novo com tooling velho tem a **escrita recusada** em vez de leitores pulando fragmento em silêncio. O achado que quase custou o formato: o id de membro era escrito em ASCII e lido em ASCII, round-trip assimétrico que tornava um container com id não-ASCII permanentemente ilegível **depois** que os originais já tinham sido apagados (R1 blocker do review da S03) — hoje UTF-8 nas três posições de marcador. O comando nasceu **registro de operações**, não script (D4): `scripts/forge-sweep-registry.js` é genérico sobre `{name, description, plan, apply}` com dry-run por default, confirmação só depois do preview computado e isolamento de falha por operação — provado por uma operação falsa que obtém preview e relatório de pulados sem tocar o código do preview —, e `scripts/forge-sweep-project.js` registra exatamente **uma** operação. Na frente dele, um gate de elegibilidade fail-closed (`scripts/forge-sweep-eligibility.js` sobre o export aditivo `workingStatus` de `scripts/forge-vcs.js`, uma única consulta de status classificando as quatro classes; exclusão por **target**, não por membro, nomeando o arquivo ofensor). Wrapper dirs (`.gsd/milestones`, `.gsd/tasks`) só entram atrás de `plan(cwd, { includeWrapperDirs: true })` e a CLI **nunca** expõe o opt-in (D11) — porque `scripts/forge-wrapper-readers.js` congela o inventário dos enumeradores que não aprenderam o container, com teste que varre `scripts/` de verdade e falha por igualdade de conjuntos nos dois sentidos. **A D12 é a lição de processo desta milestone, e ela mudou uma coisa só:** a suíte passa a rodar também na fronteira `complete-slice` (rodou no fecho de S04, S05 e S06, e a execução da S07 é **final e confirmatória**, não a única) — o que ela **não** mudou é a regra de que executor escreve teste e não o executa. O motivo é medido, não teórico: três das seis tasks da S05 auto-reportaram 100% dos must-haves `met` tendo escrito suítes que não passavam, e nada além da execução no fecho pegou isso. **A S04 foi cortada pelo próprio gate, com veredicto `NO-TARGET`**: a assinatura de D9 (vírgula no **valor** de `facts[].source_unit`, não na linha crua) casou **0 fatos em 707 avaliados / 117 fragmentos** do store de referência real, com 0 falsos positivos e um controle negativo medido (grep ingênuo devolve 64, todos vírgula de fim-de-linha JSON) — T02/T03 daquela slice nunca foram despachadas. O corte é informativo porque o resíduo **existe** (~25 entradas, `MEM077` com 11 fontes) mas vive no corpo markdown de `legacy-orphan.md`, fora de `facts[].source_unit`; alargar a assinatura é re-escopo de D9 e decisão do operador, então ficou como backlog nomeado e o detector read-only (`scripts/forge-legacy-residue.js`) permanece no branch. As seis objeções de review que ficaram abertas ao final de S06 (S05 R3/R9/R13/R16 e S06 R3/R4) foram **todas arbitradas** na triagem: S05 R3 fechada **sem mudança de código** — o journal de desfazer da S08 resolveu a substância (`tool-undo` torna `untracked`/`ignored` elegíveis sem `--force`), nenhum dos dois remédios propostos (alargar `--force`, criar `--force-untracked`) foi adotado; S05 R9 fechada — os testes fail-closed já não passam verde sem git, a suíte sai não-zero a menos que `FORGE_ALLOW_NO_GIT=1`; S05 R13 fechada — o hardening `shell:false` foi **mantido** (reverter hardening correto para satisfazer disciplina de escopo pioraria o módulo) e o desvio de escopo ficou **registrado**, não revertido; S05 R16 fechada — o gate D11 continua fechado, mas a contagem de wrapper dirs protegidos passou a ser sempre reportada; S06 R3/R4 fechadas — os rótulos de cobertura foram corrigidos para dizer exatamente o que medem, docs regenerados, nenhum balde novo, a identidade de quatro vias intocada. Depois de S06 veio a **S09**, que remove o eixo de calendário inteiramente: `scripts/forge-sweep-sealed.js` seleciona membros por três provas de fechamento — (a) entrada no ledger, (b) timestamp válido embutido no id, (c) forma de id que `parseStorageKey` recusa como inescrevível — nomeia os containers `sweep-project-NN` sequenciais (sem mais `YYYY-QN`) e carrega o intervalo de datas (`dateRange`) junto com o container; `CURRENT_SCHEMA` subiu para `fragment-store@3.0.0` no mesmo commit que trocou o formato, marcado **breaking**. A regra de elegibilidade foi estreitada três vezes por três mecanismos diferentes, cada uma a mesma forma de falha (uma prova que prova menos do que alega): o risk gate achou um produtor vivo de chaves locais nuas (`skills/forge-sweep/SKILL.md:262` escreve memória sem `--milestone`); um teste de precisão que a própria slice escreveu mostrou que o timestamp de um id de milestone é **criação**, não fechamento; e um challenger independente de família oposta (Codex) argumentou que rejeição pelo parser não é inescrevibilidade permanente — resolvido não estreitando de novo, mas persistindo a prova admitente por membro e fixando a gramática com um teste que nomeia a consequência. Um dogfood contra o store de referência real (só preview, nada aplicado) achou um bug `high` que nenhum mecanismo anterior pegou: as regexes da prova (b) ancoravam em `^ask-<dígitos>`, mas todo id de sessão real carrega um prefixo **duplicado** (`ask-ask-<data>`), então a prova não casava **nenhum** fragmento real — corrigido; o store de referência foi de 222 elegíveis sob o calendário para **508 de 529 membros elegíveis, 21 pulados com motivo, com os totais reconciliando**. **Revisão em toda a milestone: 21 objeções, zero abertas.**

### O contrato de roteamento passa a viver onde a sessão lê (forge-instructions.js)

Toda a § Worker Engine Routing descreve como o engine é **decidido** — e nada ali obriga o
único agente que **lê** a decisão: o modelo dono da sessão. Uma decisão que um modelo lê é
uma decisão da qual um modelo se convence a sair. Já foi medido (TASK-021): quatro tasks
roteadas para um engine não-Claude rodaram **4/4 em Claude**, e o único rastro foi uma linha
de log que a narração da sessão trocou por "bug de tooling da frota".

Correção: `scripts/forge-instructions.js` projeta as regras num bloco gerenciado
(`<!-- forge:routing-contract:start … end -->`) dentro do `CLAUDE.md` do projeto — e do
`AGENTS.md` quando existe. **O par de marcadores é a prova de propriedade**, mesma regra do
marcador de origem do instalador: bytes fora dos marcadores voltam intactos pelo splice,
arquivo sem bloco recebe append, e bloco ambíguo (dois inícios, dois fins, fim antes do
início, marcador solto) é **recusado por nome** — reparar por chute é escolher quais bytes
do operador apagar. Detector é fence-aware (esta doc cita os marcadores) e o EOL do arquivo
manda (checkout CRLF não vira LF).

O bloco enuncia o **invariante** e nunca embute snapshot da config: uma afirmação medida no
sync está errada na primeira edição de prefs. Ele nomeia o resolvedor, o sidecar, o
`worker-engine-fallback` como única degradação legítima, a proibição de executar inline, e
que rota inerte é defeito de configuração — não desculpa.

Chamado no `/forge-init` — o único que pode **criar** o arquivo — e no bootstrap de
`forge-auto`, `forge-next`, `forge-task` e `/forge`, esses quatro com `--no-create`: semear
`CLAUDE.md` num diretório não inicializado faria o guard "projeto não inicializado" da run
seguinte ler como inicializado. Sempre advisory (falha é reportada, nunca para o run).
`--quiet` cala só `unchanged` e `absent-and-not-requested`: **recusa nunca é silenciosa**.
`--check` é read-only e sai 1 em drift. Spec canônica: `shared/forge-dispatch.md § Routing Contract
Projection`; guards: `scripts/forge-instructions.test.js` (34) + Seção 114 do smoke.

### Review pairing dinâmico por autoria (M006)
Resolver o challenger e advocate de cada review pela autoria do código reflete a realidade de que desafios independentes (de quem não escreveu) encontram brechas que dois Claudes não acham. `challenger: auto` resolve para a família **OPOSTA** ao autor (reduz viés de auto-preferência — paper arxiv 2404.13076); `advocate: auto` resolve para a **MESMA família** do autor. Autoria é derivada do campo `engine` dos dispatch events (Claude vs Codex) agregada por majority determinística. **`--mode defend` já existe** em `scripts/forge-xllm.js` (docs `:43`, `authorizeSidecar` `:1691`, validação `:2353`), então um autor não-Claude passa a ser defendido pela **própria família** — a degradação para advocate Claude não é mais o caminho normal. Ela continua alcançável de propósito: quem sabe que o adapter falta (cópia instalada antiga, probe falho) passa `defendAvailable: false` e recebe o comportamento histórico, com o evento `review-pairing-fallback: defend-mode-unavailable`. Nunca bloqueia em nenhum dos dois caminhos. Lógica em `scripts/forge-review-pairing.js:223-225`. Lógica em `scripts/forge-review-pairing.js`; Step 0 roda a CLI uma única vez por review. Defaults `challenger: claude` e `advocate: claude` permanecem — flip de `auto` é decisão pós-dogfood. Spec canônica sem redefinição: `shared/forge-review.md § Step 0`.

### `scope: environment` do sidecar deixa de ser desculpa auto-aceita (TASK-020)
`environment` é a **única** categoria que converte "não fiz" em "aceito", e a verificação dessa declaração era **textual, feita sobre um texto que o próprio sidecar escreve**. Resultado medido: **13 alegações falsas em três sessões** — 6× `git-commit-required` na M017, 6× `sandbox-exec-blocked` no projeto lookchina, e a 13ª durante a própria TASK-020. Em todas o trabalho estava correto e nenhuma estava provada; em uma delas **6 de 9** must-haves (toda a prova comportamental de uma task) ficaram sem verificação. **Três buracos que se compunham:** (a) o corroborador de `git-commit-required` era tautológico — `/\bgit\b|commit|push/i` sobre `item + note`, então qualquer note que **mencionasse** git se auto-corroborava (inclusive uma que dizia literalmente *"the task prohibits running any git command"*); agora corrobora **só contra `entry.note`** (nunca o `item`, boilerplate ecoado do plano) e exige operação de **escrita** git via `GIT_WRITE_RE` — o mesmo rigor que `sandbox-exec-blocked` já tinha em `:64-73` e que nunca fora aplicado ao vizinho. (b) `needsReverification` **e** `affectedEntries` filtravam por `reason === 'sandbox-exec-blocked'`, então a rede da TASK-015 nunca disparava para os outros quatro; ambos passam a compartilhar `isReverifiable()` — os **4 reasons de execução bloqueada**. `gsd-write-refused` é **deliberadamente excluído**: a alegação é sobre escrever `.gsd/**`, e uma suíte verde nunca toca esses arquivos, logo seu exit code não pode ser evidência (achado do review R1, arbitrado pelo operador; a versão inicial cobria os 5 e promovia por evidência irrelevante — reproduzido ao vivo). **Trigger e seletor mudam sempre juntos** — estreitar só um produz gate **verde inerte** (dispara, gasta a suíte, não seleciona nada). (c) `resolveVerifyCommand` detectava stack só por `package.json`/`go.mod`/`Cargo.toml`/pytest/`Makefile` e devolvia `null` neste repo zero-dep — mesmo com a rede disparando não havia comando a rodar; agora cai para `.gsd/CODING-STANDARDS.md § Lint & Format Commands → **Test:**`, descartando qualquer trecho que exija parsing de shell (glob, metacaractere, **aspas** e barra invertida — o spawn é `shell:false`, então só passam comandos tokenizáveis sem perda por split em espaço). `--gsd-dir` é encadeado até a CLI e as **4 mirrors** porque em modo worktree o `.gsd/` **não** está sob o `CODE_DIR` e walk-up não o alcança. **Regra operacional durável:** `reason: environment` vindo do sidecar **nunca** é evidência — exige re-execução pelo orquestrador, sempre. **Gaps registrados** em `.gsd/KNOWLEDGE.md § Review follow-ups`: `hasDivergentCommandNotes` não gateia notes sem runner token; o template do `/forge-init` (`commands/forge-init.md:415-419`) **não emite** `- **Test:**`, então projetos novos zero-dep não herdam o fallback de (c) até alguém acrescentar a linha à mão.

### Sinal de sobreposição entre runs — o sinal, não a fila (S07)
Duas runs concorrentes podiam mexer no mesmo arquivo e ninguém sabia disso até o merge. S07 grava exatamente o sinal que uma fila de integração consumiria, e **nada além disso**. **Registro:** `scripts/forge-touch.js --record <run-id>` deriva os toques **do git** — `git diff --name-only <merge-base>..HEAD` (base via `gitDefaultBranch` **importado** de `forge-isolation.js`; uma quarta implementação da relação seria o defeito) **união** `git status --porcelain` — e persiste em `touched` no `RunRecord`, campo **aditivo** pelo mesmo motivo que `branch`/`root`/`project` foram: registro antigo continua legível, nada migra, o arquivo em disco fica byte-idêntico até `--record` dar uma razão real de mudar. **Por que git e não o evidence log:** o log registra *chamadas de tool* (arquivo escrito e revertido conta como toque; arquivo mudado por um `sed` no Bash não conta); git responde a pergunta certa — "o que essa branch mudou em relação à base" — que é a mesma que o merge futuro faria. **Comparação:** `scripts/forge-overlap.js --check` confronta os snapshots e emite `overlap | clean | inconclusive` com **censo** (`runs_examined`, `runs_with_touch_data`, `pairs_compared`, `files_compared`, `skipped[{id,reason}]`), e todo skip tem razão **nomeada e enumerada** — jamais descarte silencioso. **O invariante que carrega a slice inteira:** `clean` é uma *afirmação sobre trabalho feito* ("confrontei estes pares e não achei colisão"), logo **`pairs_compared === 0` é `inconclusive`, nunca `clean`** — um comparador que diz "limpo" sem ter comparado reporta a própria inatividade como boa notícia, e esse relatório é indistinguível byte a byte de um detector quebrado. Essa milestone pagou três rodadas por exatamente essa forma (um `grep` que honrava `.gitignore` e não varria nada; o scanner que o substituiu, cego à própria palavra-alvo; o padrão alargado, ainda evadível por reescrita). O mesmo piso vale um nível abaixo, no registro: `readTouched` devolve `null` para "nunca gravado" e isso **nunca** colapsa com `{examined>0, repos:[]}` = "gravado e honestamente vazio". **Superfícies:** `forge-doctor --check run-overlap` (advisory — `ok: true` sempre, `--check all` continua exit 0 **com** sobreposição presente) e o par record→check invocado por `skills/forge-auto` e `forge-next` antes de despachar `complete-slice`: imprime o flag e segue. **`exit 0` é propriedade do processo**, asserida spawnando a CLI, não afirmada em comentário. **Fronteira travada — o que S07 recusa por decisão, não por falta de tempo:** ordenação de runs, bloqueio de merge, merge especulativo, merge groups, bisect, sugestão de "quem mergeia primeiro", persistência de fila. Isso é **fila de integração** — produto inteiro, decisão do CONTEXT § Deferred Ideas. Um plano futuro que cresça nessa direção está errado por mais elegante que seja; o teste de T02 assere a ausência (nenhuma saída contém ordem recomendada, nenhum código escreve estado de fila). **Gap em pé, tornado legível em vez de escondido:** `discoverRepos` anda **um nível só** (item `I-20260803060030`, a segunda falta pendente da TASK-021) — em vez de mudar a profundidade da varredura sobre dado vivo do operador na última slice, o repo que não resolve entra no censo com `reason: repo-path-unresolved` em vez de sumir, e o item segue aberto para a triagem final. **Sem constante compartilhada JS↔Swift:** S07 não escreve em `app/**`, então o critério #15 (paridade) **não** dispara e `forge-app-workspace-marker.test.js` não foi estendido — e isso é **declaração verificada, não omissão**: a Section 89 do smoke assere por commit (não por range — um fix de UAT da S03 pousou entre T01 e T02 e *toca* `app/`, então atribuição por range acusaria a slice errada) que nenhum commit de S07 toca `app/`, com controle positivo provando que o predicado não é cego.

### `forge-sweep-project` ganha journal de desfazer — o container já era o journal de conteúdo (S08)
A premissa que destrava a slice: `ungroup()` (`scripts/forge-epoch-group.js:397`) já reconstitui cada
membro byte a byte a partir de `unit.id`+`unit.content` — o container **é** o journal de conteúdo,
provado por dois testes (incl. BOM/CRLF). Nenhuma task de S08 duplica bytes de fragmento em lugar
nenhum. O que faltava: (1) `ungroup` **recuperável** após falha parcial — resolvido tornando-o
idempotente (destino já existente com bytes **idênticos**, `Buffer.compare === 0`, conta como
restaurado via campo aditivo `alreadyPresent`, nunca lança; bytes **diferentes** continuam lançando,
o invariante loose-vence-agrupado da S03 R3 fica intacto). A alternativa — staging + promoção
atômica — foi rejeitada: não existe rename multi-arquivo atômico no Windows, e um diretório de
staging sob `.gsd/` recriaria a própria patologia de limpeza que pretendia evitar. (2) registro
persistido de **ponteiros**, nunca conteúdo (W3): `scripts/forge-sweep-journal.js`, JSONL
append-only em `.gsd/forge/sweep-journal.jsonl` (mesmo idioma do `events.jsonl`) — caminhos de
container (relativos POSIX), timestamps, operação, fase e sha256 **advisory** do container
(detecta divergência, não é segunda fonte de bytes). (3) fundamento de elegibilidade nomeado
`tool-undo`, que estende `createEligibility` (S05) para aceitar alvos `untracked`/`ignored` (diretos
ou por ancestral — exatamente o caso do S05 R3: `.gitignore` cobrindo `.gsd/`) quando o journal
existe; `modified`/`added`/`deleted` continuam recusando sempre — estado sujo de arquivo rastreado
sinaliza edição humana em curso, hazard que o undo não endereça (undo devolve bytes pré-apply, o
problema é atropelar a edição). O ramo sem-VCS fica inalterado (herdada 7, travada). (4) semântica
de falha do registro: append de *intent* pré-apply é obrigatório; se falhar **e** qualquer alvo
aceito tiver `basis: 'tool-undo'` → aplicação inteira **recusada** (exit 1, motivo nomeado, zero
mutação) — nunca degrada para "prossegue" (B2); se falhar com todos os alvos `basis: 'vcs'` → warn
em stderr e prossegue (a garantia desses alvos é o VCS, não o journal). (5) superfície de CLI
`--undo <container>`, restaurando via `ungroup`, resolvido estritamente contra containers
registrados no journal — nunca um caminho arbitrário do operador. D11 permanece intacta: a CLI
segue sem nenhum caminho para ativar wrappers, então o journal nunca registra container de
wrapper — mas `ungroup` teve os **dois** ramos consertados (store e wrapper), porque é chamável
como biblioteca sobre containers de wrapper. **Resolve a substância do S05 R3** (o comando deixa de
ser inerte no caso `.gsd/`-ignorado) sem alargar `--force` nem reabrir as duas variantes já
rejeitadas — o item R3 permanece formalmente aberto para o operador fechar na triagem final, junto
com R9/R13/R16 (S05) e R3/R4 (S06). S08 não é coberta por nenhum critério `IN-` do SCOPE original —
foi acrescentada após o review, por decisão do operador em 2026-08-04, com origem em S05 R3.

### O calendário era um proxy ruim para "encerrado" — trocado por três provas diretas (S09)
S03 derivava o rótulo de agrupamento (`YYYY-QN`) do relógio de parede: um projeto ocioso produz um
trimestre selado vazio, um projeto intenso produz um trimestre grosso demais, e há ambiguidade de
fuso/limite em cada virada. O calendário nunca foi o critério real — era um substituto para "ninguém
escreve mais aqui", e um substituto ruim: mede o tempo passado, não se o endereço morreu. S09
substitui o eixo por varredura sob demanda (`sweep-project-NN`, numeração sequencial compartilhada
entre os três stores) disparada porque um operador julgou que já acumulou o suficiente — a mutação
de memória institucional acontece porque um humano olhou e decidiu, não porque outubro chegou, a
postura mais segura para uma operação cujo risco é perder história. `scripts/forge-sweep-sealed.js`
é o módulo que substitui o calendário: `sealedBy(unit, ctx)` só agrupa com prova direta —
**(a) ledger** (entrada para a unidade dona do id), **(b) id-date** (timestamp válido embutido no
próprio id, ou `ask-<data>`) ou **(c) extinct-id** (formato que `parseStorageKey` recusa hoje, então
nenhum caminho em curso pode produzir aquele id). O dano que essas três provas evitam não é visível
quando acontece: `forge-memory.js:692-704` (`writeFragment`) mescla **apenas** contra o caminho
solto — agrupar uma unidade que ainda vai receber escrita faz a próxima gravação começar do zero e
**sombrear** os fatos já acumulados (regra solto-vence-agrupado). Nenhum teste de "agrupou e
desagrupou igual" pega esse dano; só um teste de precisão que cerca uma unidade viva de unidades
elegíveis pega. A prova (c) foi **estreitada** durante T02 por um achado que refutou sua própria
premissa: a hipótese original era que só uma migração one-shot (`forge-memory-migrate.js:451`)
produz chave local nua (ex.: `S02`); falso — `skills/forge-sweep/SKILL.md:262` grava memória sem
`--milestone` e isso está **em curso** hoje, não é arqueologia. Sem esse achado a task teria
agrupado (e sombreado) memória institucional viva sob a bandeira de "formato legado". A assimetria
que decide a direção do estreitamento: falso negativo deixa resíduo solto (inofensivo, estado
atual); falso positivo sombreia memória institucional (não-reversível pelo journal do S08, que
desfaz o container, não a mescla que já aconteceu na próxima escrita). `CURRENT_SCHEMA` sobe para
`fragment-store@3.0.0` no mesmo commit que muda o formato do container (T03) — nunca depois, num
commit separado, porque é a última slice antes da PR e o bump é, na prática, irreversível.
Containers `YYYY-QN` legados continuam **lidos**, nunca escritos ou migrados.

### Worker truncado deixa de ser um ramo que não existe (Layer 0)

Um subagente cuja mensagem final é cortada chega, a jusante, **byte a byte igual** a um que
terminou: nos dois casos a chamada `Agent()` retornou. O bloco `---GSD-WORKER-RESULT---` é a única
coisa que os separa — e ele está ausente exatamente no caso em que importa. O defeito não era uma
heurística fraca: era a **ausência de ramo**. Um `grep` por tratamento de bloco faltante nos três
orquestradores (`skills/forge-{auto,next,task}`) devolvia **zero**: o `Step 5. Process result`
tratava `done`/`partial`/`blocked` e não tinha linha para "nenhum bloco". Sem ramo nomeado o modelo
improvisa — numa sessão medida ele inventou um resume-por-`agentId` enquanto o trabalho de um
executor de 17 min e 300k tokens estava **pronto no disco, não lido**. A improvisação não é o
defeito; o ramo faltante é.

**Layer 0** entra antes das três camadas existentes (Retry Handler / Failure Taxonomy / Node
Repair), e a precedência é a justificativa: as três leem um sinal que o worker **emitiu**; um worker
truncado não emitiu nenhum, então roteá-lo para qualquer uma delas é classificar um valor que
ninguém leu. `scripts/forge-worker-result.js` decide por **marcador + enum de status**, e por mais
nada — o **último** marcador vence (agentes citam o próprio template na prosa, e um placeholder
`blocker: <description>` vazando do template citado vira uma objeção que o worker nunca reportou;
o teste que prova isso precisou ser reescrito depois que um bite mostrou que asserir só sobre
`status` não morde — a sobrescrita de chave concorda com as duas escolhas de marcador).
**Deliberadamente não distinguido:** "o stream cortou" × "o agente esqueceu o bloco". O remédio é o
mesmo, então um rótulo separando os dois compra zero decisão — e a única forma de adivinhá-lo é
heurística de forma de prosa (cerca não fechada, sem pontuação final), o tipo de sinal confiante e
não-medido que este repo já teve que apagar antes.

A recuperação lê **o que o próprio worker escreveu**, nunca inventa: `worker-event` (a linha que o
executor appenda em `{M###}-events.jsonl` **imediatamente antes** do bloco — mesmo precedente do
salvage de `DEFENSE_FILE` em `shared/forge-review.md § Step 3`), ou `summary-file` **E**
`plan-status: DONE` juntos — nunca um sozinho, porque um worker que fez só um está em voo.
`vcs-delta` **nunca** decide: arquivo mudado significa que houve trabalho, não que a task concluiu;
ele existe para separar "não fez nada" de "fez muito e perdemos o relatório", que é a diferença
entre re-despachar barato e re-despachar por cima de trabalho vivo. `must_haves_status` **nunca** é
sintetizado — é a alegação medida do worker sobre os próprios must-haves; ausente, fica ausente,
para o verifier e a Layer 3 rodarem sobre evidência real. Piso anti-silêncio: as 4 sondas são
sempre reportadas com desfecho do conjunto fechado `hit | miss | unavailable`, e `miss` (olhou, não
achou) nunca colapsa em `unavailable` (não conseguiu olhar).

**O hook parou de lavar o escape em sucesso.** `validateForgeSubagentResult` bloqueava o primeiro
stop para pedir o re-emit e, no segundo passe (`stop_hook_active`), falhava aberto — correto, evita
loop infinito — mas retornava **antes de computar `hasBlock`**, e o chamador gravava `status: 'done'`
para um worker que nunca emitiu o contrato: a patologia "truncado é indistinguível de terminado",
carimbada no artefato cuja função é distingui-los. Agora falha aberto **e diz o que houve**
(`contract-missed`), e cada miss vira uma linha em `.gsd/forge/contract-miss.jsonl` com o `agent_id`
— que é o único cabo para o resume. Nunca cria `.gsd/forge` num repo que não é Forge; silent-fail
em tudo (MEM008). **Fronteira:** só o caminho Claude `Agent()`. O sidecar não precisa — o contrato
dele é um JSON em disco e uma resposta cortada já aparece como `codex-invalid-json`, reason terminal
com fallback existente; nada na máquina de estados do sidecar muda.

### Uma projeção que só pode ser escrita uma vez não é gerenciada (install)

Achado ao instalar o Layer 0: `install.sh --update` reportou sucesso e **o conserto do hook ficou
inerte**. Três defeitos que se compõem, todos da mesma família — a instalação afirmando estar em dia
sobre um arquivo que ela não toca há releases.

**(1) A prova de propriedade não existia para não-Markdown.** `addOriginHeader` só acrescentava o
marcador `<!-- forge-source:… -->` a Markdown; para qualquer outro formato devolvia o conteúdo
intacto. Como o caminho de escrita lê destino existente **sem** marcador como `user_owned`, toda
projeção `.js` virava conflito permanente na primeira vez que divergisse — congelada nos bytes da
release que a criou, com cada `--update` seguinte preservando e reportando sucesso. Medido ao vivo:
`~/.claude/hooks/forge-hook.js` parado várias releases atrás. Agora scripts recebem `// forge-source:…`
**imediatamente abaixo do shebang** (acima quebraria a execução direta — mesma regra que o
frontmatter já impunha ao Markdown), e `hasOriginMarker`/`stripOriginHeader` reconhecem a forma nova.
JSON continua sem marcador possível — não tem sintaxe de comentário — e isso é **limitação nomeada e
asserida**, não descuido: a compensação é o defeito (3).

**(2) O caminho que executa não era projetado por ninguém.** `scripts/merge-settings.js` fia os 8
hooks como `node ~/.claude/forge-hook.js`, mas o `forge-source-manifest.json` projetava só
`hooks/forge-hook.js`. Dois arquivos que precisam concordar e nenhum enxerga o outro: a cópia que o
Claude Code realmente roda não tinha dono. Corrigido no manifesto (o mesmo input com dois
`render_targets`), sem tocar em `settings.json` — que é operator-owned por decisão e o instalador
nunca reescreve. Guard: **Seção 106** do `forge-smoke.js` minera os comandos que o `merge-settings.js`
emite e exige que cada um seja destino projetado, com controle positivo para o minerador não ser cego.

**(3) O relatório era anônimo.** `Conflicts preserved: 3` sem nomear os arquivos é o que torna o
drift invisível: um destino velho no caminho de execução lê exatamente igual a um que ninguém carrega.
Achar o hook congelado custou byte-comparar contra o histórico do repo (`git show <sha>:<path>` em
loop) em vez de ler o resumo. Agora cada preservado sai nomeado, separado por remédio
(`[preserved]` × `[operator-owned]`).

**Regra durável:** o marcador é a prova de propriedade, então **todo formato gerenciado precisa
conseguir carregá-lo** — e o formato que não consegue (JSON) tem que aparecer nomeado no relatório.
Contagem sem nome é silêncio com aparência de informação.

### A prova de propriedade sai de dentro do arquivo (digest no manifesto)

Fecha o que ficou em pé acima. Marcador de script resolveu o congelamento para **um** formato a mais
e deixou a forma intacta: uma prova embutida no conteúdo não pode existir para um formato sem
sintaxe de comentário. JSON é esse formato — `forge-prefs.schema.json` e o `capabilities.json` do
renderer do Codex congelavam idêntico, com cada `--update` preservando e reportando sucesso.

`scripts/forge-projection-ownership.js` formula a decisão **uma vez** para os dois renderers
(antes cada um tinha a sua cópia, e o do Codex nunca tinha sido tocado). A escada é o contrato:
(1) nada em disco → nosso; (2) `--migrate-legacy` → nosso (escape do operador, intocado);
(3) marcador presente → nosso (comportamento anterior, **nunca estreitado**); (4) **digest bate com
o registrado** → nosso — a única rung que um formato sem marcador alcança; (5) senão, conflito.

**Estritamente aditivo, e isso é decisão.** O digest só é consultado quando o marcador falta: pode
**conceder** propriedade, nunca revogar. Uma regra digest-first seria defensável e um pouco mais
forte (impediria o instalador de sobrescrever a edição do operador num arquivo marcado, coisa que
hoje ele faz de bom grado), mas transformaria em conflito arquivos que hoje atualizam — mudança de
comportamento bem além de fechar o congelamento. Fica **registrada como não-mudança deliberada**,
com assert próprio, não como descuido.

Detalhes que custaram teste: CRLF e LF **têm** que digerir igual (checkout com `autocrlf` reportaria
todo destino como editado e recongelaria tudo); `already-current` precisa **entrar** no registro, não
só sobreviver nele (o caso real é reinstalação sobre árvore existente, sem registro anterior — e a
primeira versão desse assert **não mordia**, porque o spread do carry-forward mantinha a entrada de
qualquer jeito); dry-run **não** registra (registrar bytes nunca escritos faria a execução seguinte
se achar dona de um arquivo que não tocou); e o instalador **mescla** em vez de substituir, para um
run `--runtime claude` não derrubar os destinos do Codex.

### O relógio deixa de matar worker vivo — evidência de vida decide, teto por tier só protege

Em 22–23/10, unidades plan/execute despachadas do host Codex para o worker Claude eram cortadas
em ~295 s com o stream ainda ativo: último evento remoto ~1 s antes do kill, 0,6–1,6 MB de stdout,
centenas de eventos, `reason_code: claude-timeout`, `stage: transport`. A causa era
`DEFAULT_WORKER_TIMEOUT_SECS = 300` aplicado como deadline absoluto, e o recovery ainda herdava só
o `remainingMs` do relógio cumulativo (uma research saudável morreu em 21 s). Matar worker que
produz evento por causa do calendário descarta trabalho vivo e o rotula como falha do destino.

**Decisão: quatro pontos, um invariante.**

1. **A evidência de vida é a autoridade do kill.** `scripts/forge-sidecar-liveness.js` é o módulo
   neutro que os dois transportes alimentam: 60 s sem primeiro evento é falha de partida, 120 s sem
   evento e sem tool em execução é `slow-suspect` (só reporta), 240 s é `dead`. Durante uma tool, a
   prova local de três estados (positiva, negativa, indisponível) estende o prazo por tempo limitado.
   O detector de loop (as mesmas 5 tool calls sem escrita nova) emite `slow-suspect` e o evento
   `sidecar-no-progress`, sem matar. Calibração `claude-silence-v2` só aperta dentro de [piso, default].
2. **O teto por tier é só rede de segurança.** `scripts/forge-worker-timeout.js` define
   `TIER_CEILING_MS` (light 15, standard 30, heavy 60, max 90 min). `workers.timeout` explícito
   sobrescreve o teto; o 300 legado é ignorado com aviso (`legacy-300-ignored`), porque aplicá-lo
   recriaria o incidente.
3. **Teto estourado com stream vivo é `budget-exceeded-while-active`.** Não é `claude-timeout` nem
   `claude-anomalous-silence`, e não é falha do destino. Permite **no máximo um** resume da mesma
   sessão Claude (`same-session-resume`, só plan/execute, com sessão gravada em disco e apagada ao
   concluir), depois de reconciliar as escritas, com receipt novo encadeado. Codex e `dead` nunca
   são retomados: silêncio real segue para o próximo candidato.
4. **O recovery não tem mais o relógio cumulativo de 60000 ms.** O estado v2 deixa de carregar
   `remainingMs`; cada sidecar de recovery recebe o teto cheio do tier (`ceilingFromRoute`) e o
   término é garantido pela lista finita de candidatos, não por um orçamento que se esgota.

**Prova.** `scripts/forge-sidecar-liveness.test.js` (estados, prova local, loop),
`forge-worker-timeout.test.js` (tetos e `legacy-300-ignored`), `forge-claude-sidecar.test.js`
(kill por vida, classificação, calibração v2), `forge-appserver-client.test.js` e
`forge-appserver-liveness.test.js` (mesmo contrato no Codex), `forge-attempt-recovery.test.js`
(teto cheio, um resume, nenhum para codex/dead), `forge-unit-sidecar.test.js` (fluxo
`--claude-resume`) e `forge-liveness-heartbeat.test.js` (heartbeat aditivo ao host).

**Limites declarados, não esquecidos.** agy não tem liveness (spawn síncrono sem stream): fica só
com o teto absoluto. No Windows não há CPU por processo, então a prova local fica
`proof-unavailable` e a extensão expira em 660000 ms. A calibração v2 só aperta, nunca afrouxa
acima do default. Codex não é retomado. Provas offline com fixtures não estabelecem comportamento
do provedor real.

### 2026-11-19 — Cronologia de alocação com qualidade entre slices (issue #440)

**Problema.** Uma opção aceita pode exigir slice, revisão, correções e a próxima
slice. O validador ordenava globalmente os tipos de alocação, tornando esse DAG
impossível de representar sem trocar papéis ou alterar o contrato já aceito.

**Decisão.** A ordem das linhas declara a cronologia, enquanto os tipos preservam
seus papéis. Toda dependência entre linhas distintas exige a linha pré-requisito
antes da dependente. Entre slices, o grafo do ROADMAP deve provar também os
caminhos transitivos por nós de qualidade; a cronologia sozinha não determina o
despacho do controlador. Refinamentos preservam todas essas obrigações, e uma
única linha de qualidade não prova ordem interna. A execução continua passando
pelos gates próprios do lifecycle. Seleção, hashes, escopo e teto não mudam.

**Evidência e limite.** O novo teste hermético `forge-staged-roadmap-time.test.js`
reproduziu a recusa e cobre a sequência de três slices, inversões, dependências
transitivas ausentes, papéis, contrato e partes refinadas. A revisão independente
encontrou a lacuna transitiva na primeira versão, corrigida antes da utilização.
Essas provas não constituem CI, integração, instalação ou E2E de provedor real.

### 2026-11-19 — Nova transferência da mesma tentativa retida (issue #443)

**Problema.** A transferência canônica deixa o run ativo na sessão nova. Se essa
sessão também encerra antes do término da tentativa, a exigência de run inativo
impedia uma segunda transferência do mesmo begin, receipt, lease e claim.

**Decisão.** O primeiro caso conserva a exigência de inatividade. O caso repetido
exige outro ator observado no mesmo host, a última transferência terminando no
owner atual e escopo exato da tentativa original. Histórico só dá elegibilidade;
callbacks vivos, perguntas, atestações explícitas e revalidações sob lock continuam
obrigatórios. A operação captura run e espelho de compatibilidade sob o fence.

Uma aprovação anterior só é reaproveitada se a projeção das imagens anteriores
capturadas pelo handle vivo reproduzir exatamente a identidade, pergunta e delta
já respondidos. O handle comprova apenas a nova transição canônica. Outros deltas
novos continuam exigindo aprovação correspondente; histórico serializado não
restaura capabilities nem aprova mudanças. A revisão encontrou a lacuna de
reconciliação após a segunda transferência e essa composição a corrigiu.

**Evidência e limite.** Seis casos novos cobrem os dois hosts até replay retido,
entrega e conclusão, com zero chamadas ao provedor, além de controles negativos.
Os dez casos históricos de434–436 permanecem sem edição e passaram. Histórico
sem aprovação/prova compatível conserva a reconciliação explícita. Os testes
não demonstram parada de processos do SO, provedor real, CI ou instalação.

## 2026-11-19 — Custódia de preparação sem invocação (#442)

**Problema.** Uma recusa canônica antes da invocação nativa deixava a janela do
owner retida; o encerramento só aceitava receipt ready. A recuperação inventariava
todo o checkout SVN e podia atingir svn-snapshot-limit antes da inspeção útil.

**Decisão.** Introduzir preparation-no-invocation-v1 como perfil explícito de
coordenação, elegível somente para receipt failed/provider_called:false sem
candidato retido. Mede controles nomeados, receipt/request/run, geração e raízes
físicas; declara conteúdo de código não medido. O perfil completo e seus limites
permanecem. Nenhuma flag importada prova ausência de invocação: o adapter vivo do
host ainda exige cobertura/join de todos os possíveis escritores, observação de
não invocação, reconciliação, ciência da cobertura limitada e rechecagem cercada.
O wrapper CLI tenta o encerramento nos dois retornos de falha e conserva resultado
e bytes do receipt. Retirement conserva decisão, vínculo pessoal e claim próprios.
Não há aceitação de código, reset, dispensa de claim ou nova inferência nesse caminho.

**Evidência.** Oito casos novos exercitam CLI real, recusa após accept-native,
reentrada em falha salva, prova incompleta e candidatos retidos nos dois hosts.
Dois casos adicionais usam SVN local real com arquivo não relacionado acima do
limite padrão maxFileBytes: inspeção/recuperação/retirement limitados passam sem
inventariar a árvore, e a medição estrita continua recusando antes/depois. Isso
reproduz o limite de bytes, não o de500mil entradas. Fixtures sem provedor; revisão
independente e integração permanecem gates separados. Não recupera o consumidor
relatado nem resolve o limite global de20000entradas do owner observado no dogfood.

### 2026-11-21 — Prova de conclusão lê só os candidatos canônicos (issue #445)

**Problema.** A conclusão genuína podia ser recusada pelo censo de registros irmãos
não relacionados, ao ultrapassar 256 nomes ou o orçamento agregado do histórico.

**Decisão.** Remover a enumeração do histórico compartilhado, sem aumentar limites.
O seam aditivo congelado recordCandidatePaths reutiliza o algoritmo do controller;
o inventário exato da API inclui o export. Cada candidato do alvo passa pela leitura
limitada antes de lookupRecord, que mantém checksum, identidade e âncora legada.
Somente a cópia preferida exige storage_checksum; a secundária antiga pode omiti-lo.
A comparação estável com a captura limitada recusa divergência entre leituras com
delivery-completion-unproven. O guard agregado permanece como invariante defensivo:
no máximo dois candidatos de 1 MiB somam o teto de 2 MiB; não se inventa teste que o
acione sem mudar essa pré-condição estrutural. MAX_JSON, limite de slices (256) e
cache (1024 arquivos/8 MiB) permanecem intactos.

**Evidência e limite.** Fixtures herméticos cobrem histórico alheio acima dos dois
limites antigos, arquivo alheio grande/malformado, compatibilidade legada, recusas
exatas de tamanho/checksum/identidade/links e divergência entre leituras, incluindo
restauração positiva e os checks de conclusão anteriores. Links em registros
não relacionados deixam de ser inspecionados por esta prova; ancestrais e candidatos
do alvo continuam rejeitados. A lacuna de hardlink é pré-existente: readSource e
readBoundedStableFile não rejeitam nlink > 1; esta mudança não cria outra política.
Fixture verde não é prova histórica real, nem de provider, CI, release ou instalação.
Revisão independente e prova real do S01 ficam registradas pelo owner após o writer.

**Pressão de cache por candidato legado ausente (q445-review-r1).** Mecanismo provado:
cada conclusão inseria também os candidatos legados ausentes (transaction e result) em
`deliveryCache.files`, e entradas sem bytes consumiam os 1024 slots reservados a
arquivos existentes. Decisão: observações de ausência ficam em `deliveryCache.absent`,
mapa separado, limitado a 1024 entradas (`delivery-source-limit`), sem bytes e sem
ocupar `files`. A guarda `cache.files.size >= 1024 || cache.bytes > 8 * MAX_JSON`
permanece idêntica; MAX_JSON, 256 slices e 8 MiB não mudam. A releitura final
(`revalidateDeliveryCache`) cobre existentes e ausentes: candidato que aparece antes
dela falha com `clock-source-unstable`. Compatibilidade legada, checksums, caminhos
seguros e TOCTOU preservados.

**Evidência e limite da reprodução.** RED antes da edição: milestone hermético com 130
slices completas (fixtures públicos, controller real) comprovou só 113 das 130, e as
demais recusaram por limite de cache; a calibração do teste afirma que os arquivos
existentes cabem em 1024 mas existentes+ausentes não. GREEN depois: 130/130 provadas,
mais teste de candidato legado que surge antes da releitura final. Isto prova o
mecanismo de pressão no código atual. NÃO prova regressão contra o código antigo: não
houve comparação completa antigo/atual, e a alegação original segue sem esse
veredito. O wrapper source16 falhou aqui só por delta não relacionado
(`.forge-claude-sidecar-*/prompt.txt` do próprio sidecar), não por esta mudança.


## Standalone review telemetry scope (issue #446)

Problem: the task review contract required `unit: task/<id>`, but the canonical emitter required milestone/slice and discarded the task unit. Callers could not meet both contracts without inventing scope or hand-writing an event.

Decision: add an explicit, bounded `--unit task/<id>` mode, mutually exclusive with milestone/slice. Keep legacy milestone serialization and validation unchanged when no unit is supplied; use the same explicit task scope for unavailable-agent companions. Preserve the recorded task unit in advisory audit drift output. This adds no dispatch, authorization, provider, migration or preference behavior.

Evidence: public builder/CLI coverage for task rows, companion rows, invalid/mixed scopes, no-write refusals, dry-run, and audit task identity, alongside existing byte-stable milestone tests. A disposable prototype demonstrated the old task-only refusal and the corrected behavior with zero provider calls. Actual source application is validated through the same repository tests before delivery; provider operation and client UI are outside this proof.


## Native memory failure provenance remains tri-state — #444

The native memory failure receiver converted every value except true to false, losing unknown provenance and accepting malformed values. Preserve explicit true, false and unknown; omitted provenance becomes unknown, and other values refuse before result, receipt or event publication. True continues to require the existing exact native telemetry identity. Existing receipts and replay identities remain unchanged.

Validation:18 public-API cases cover false/unknown/omitted values, nine invalid values, valid true telemetry, telemetry failures, immutable replay and conflicting payload identity. Tests use isolated temporary roots and synthetic telemetry; no provider is called.

## Historical completion and current writer authority remain separate — #457/#458

Problem: a verified repair was projected through the current claim/session and current source hashes. A later task's claim, legitimate owner transfer or authorized source rewrite therefore reselected an already completed task. Worktree execution/review callers also confused artifact ownership with the physical code directory, and source globs treated ordinary ignore rules as inherently unknowable.

Decision: validate historical completions through the immutable repair baseline, committed begin/complete events, run lineage and captured historical delivery. Preserve live actor/claim/current-source checks for active repair and new completion. An ordinary between-unit owner transfer with a retained claim additionally proves that exact claimed unit's authenticated terminal delivery and absence of pending activity, preserving claim bytes. Legacy single-root captures under current structured claims require exact matching physical roots; they cannot prove multiple roots.

Native execution uses an explicit owner-side delivery entry over the existing strict protocol. Verification and review identify CODE_DIR and artifact owner separately; Git review includes nonignored untracked files without staging. New captures bind their ignored-source inventory to revision and workspace; legacy ambiguous captures remain refused. Windows environment promotion supports a closed literal-prefix grammar and refuses semantics it cannot preserve. Acceptance evidence is stable and attributable; strict stale observation is unchanged. External data and command budgets remain declared requirements, not inferred environment.

Evidence: targeted historical-repair/resume/security tests, source-scope and supervised Windows verification tests, native delivery and Git review fixtures, and the integrated real-worktree regression in scripts/forge-issues-457-458-integration.test.js. These are repository checks with simulated providers; independent review, genuine CI, release, installation and consumer acceptance retain their own gates. The numbered disposition is docs/issue-458-checkup.md.

## Personal namespace validation does not bind an ephemeral mutex holder — #460

Problem: another legitimate context operation can release the mutex directory after the namespace reader observes it and before realpath. The resulting ENOENT was reported as namespace-invalid, including during concurrent CLI binds. A private real acquire/release reproducer confirmed that interleaving in the published source.

Decision: validate the contained physical parent namespace and reject symbolic or non-directory lock leaves, without resolving or binding the identity/lifetime of the ephemeral holder. Bounded observations allow legitimate release, reacquisition and initial parent creation; they retain the existing namespace failure distinction for unsafe parents, links and real read errors. This is observed path validation, not OS atomicity or an anti-ABA guarantee.

Verification: deterministic private fixtures exercise actual lock acquisition/release, repeated release, safe contained parent aliases and parent creation, with refusal controls for links, changed/invalid parents and effective permission errors when the platform permits them. The original concurrent CLI-bind regression remains intact. Local checks, independent review and real CI are recorded separately; fixtures do not access the operator profile or invoke a provider.

### 2026-11-24 — Registros descritivos na prova histórica de entrega (#461)

O controller e o orquestrador compartilham o stream de eventos do milestone. A sequência do controller conta a posição física de cada registro, incluindo as linhas descritivas de execução, checkpoint, handoff e reparo. A validação histórica reconhece apenas os formatos documentados dessas linhas, vinculados ao mesmo milestone; campos de identidade parciais, formatos desconhecidos e campos extras continuam sujeitos à recusa estrita.

As quatro transações canônicas exigidas preservam identidade única, digest exato e ordem global: conclusão original antes do início do reparo e início antes da respectiva conclusão. A leitura histórica não concede autoridade de escrita; publicação e retomada ativas mantêm seus próprios vínculos de ator, raízes, claim e baseline. O teste público cobre os dois hosts e estados ativo/inativo com fixtures privadas, incluindo formatos documentados intercalados e controles negativos; nenhuma inferência ou operação de consumidor real foi necessária.

Nos testes de distribuição, uma amostra privada de `checkPins()` atingiu o limite operacional de 120 s sem concluir; o último checkpoint registrou 65 chamadas de `after()` fora da operação de validação e 69 entradas no guard físico, com cerca de 85 s acumulados em tempos inclusivos. A fronteira test-only `validateSourceConsumer(fn)` agrupa as assertivas síncronas completas dos dois consumidores, autentica o Source físico na entrada e na saída e restaura a profundidade anterior em `finally`; os guards originais das quatro APIs de validação permanecem intactos, inclusive quando aninhados. A operação não mantém escopo assíncrono, não altera callbacks virtuais nem concede autoridade de lifecycle, publicação, provedor ou escrita. A verificação de saída recusa alterações físicas persistentes, mas não promete detectar uma alteração transitória restaurada antes dela; o perfil é evidência de custo e não comprova, sozinho, a causa ou a resolução dos limites de CI.

A capacidade do CI mantém os mesmos testes, perfis publicados, gates e timeout de 15 minutos por job. A matriz passa a Linux6/jobs2/single4, macOS8/jobs2/single0 e Windows27/jobs2/single14: são 8+16+40=64 lanes agregadas, preservando o limite existente, e 53 checks de CI, incluindo os nove aliases obrigatórios. A projeção offline sobre os resultados observados encontrou, para as 16 lanes macOS, máximo de 791,931 s; somar o overhead de referência de 46,604 s deixa margem projetada de 61,465 s, sem pressupor ganho por menor contenção. Essa projeção orienta a capacidade e não prova duração futura nem CI aprovado; filas, setup e variação de execução continuam exigindo observação real. A alternativa com três workers macOS foi rejeitada antes de gerar Source porque exigiria 72 lanes e violaria o limite64. Os novos bytes de workflow, política e testes são medidos na própria camada461, com retorno exato aos preimages fca e recusa de diferenças adicionais; os 228 fixtures históricos permanecem imutáveis.

O perfil corrente de pesos do CI passa a scripts/ci-profiles/issue-461-d046.json, fora dos fixtures publicados, gerado pelas APIs canônicas a partir dos64 JSON completos da tentativa1 do run45520609582 (head d04642c71d400c73e8774978973b2a3bd39f37dc; checkout e97429c2987be07324e74d1da415a45c64f716ab). São601 unidades PASS por plataforma/1803 observações, sem misturar pesos históricos ou preencher dados censurados. A topologia53jobs/64lanes, weighted-lpt-v1 e timeout15min permanecem iguais; o replay prevê máximo497145ms, sem provar setup/contenção/duração futura ou aprovação de CI. O perfil publicado563530 e os228 fixtures continuam imutáveis; o novo arquivo tem ausência fca comprovada, guard físico do postimage atual e nenhuma preimage inventada.

### 2026-11-25 — Owner nativo retido e perfil de ferramentas de arquivo (#463)

Problema: uma intenção de despacho, retorno textual ou PID encerrado não prova
que um Agent e seus escritores conhecidos retornaram, nem publica artefatos com
as autoridades correntes. O caminho usa BEGIN/workflow/lease/claim já canônicos,
um owner retido e entrada fechada de seletores/declarações. A preparação produz
intenção selada; a admissão exige observação genuína do hook antes da execução.
O worker dedicado usa Read/Write e o parent consome apenas os comandos de controle
exatos emitidos pelo produtor, sem escrever resultado/candidato/recibo ou owner
.gsd. O owner retém bytes antes de parsear e verifica/publica separadamente.

Decisão: testemunhos opacos originais vinculam retorno, ready pendente e publicação.
Somente transições exatas before/after de artefatos e lease conhecida podem ser
projetadas; nenhum drift global é ignorado. Replay é do owner/attempt original
vivo, sem reserva/inferência nova; perda do owner continua recusa quando faltam
custódia e join. Recuperação genérica de janela órfã permanece sidecar-only.
O hook direto reobserva o produtor fixo e bootstrap, usando HMAC em fronteira
cooperativa. Não oferece autenticação de peer do kernel nem sandbox contra a
mesma conta. Nonce e localizador são correlação/dados, não autoridade.

Evidência e limites: o probe privado observado capturou operações e uso real,
mas o resultado original recusou extras de schema e o parent foi interrompido;
o reprocessamento DATA-ONLY aceitou a captura, sem converter a execução em PASS
ou demonstrar join. Fixtures privadas de IPC têm controles positivos/negativos;
um controle de ACL recusado foi preservado. R2 e o controle ACL-only foram
executados e recusados com PrivilegeNotHeld; o controle físico negativo de ACL
mais amplo não foi exercitado e não houve nova tentativa. Esses dados não provam o perfil operacional integral, esforço efetivamente
aplicado, CI, merge, instalação ou aceite. Código e procedimentos preparados
exigem revisão e checks canônicos após rebind da base; nada declara uma release.


### 2026-11-26 — CI feedback and publication duration (#470)

Problem: short per-job deadlines forced repeated partitioning and discarded valid work, while queue/setup overhead dominated total delivery time. The historical M2 replay selects 5 Linux, 5 macOS and 10 Windows jobs, with three isolated workers each (60 total), unchanged 696-unit coverage and required compatibility aliases. Replay estimates are planning evidence, not a runtime promise.

Decision: omit test-job and waiting-publisher timeouts and remove the default collector total deadline. GitHub hosted-job platform limits still apply. A caller may explicitly contract a collector deadline. Per-request timeouts, cumulative IO limits, exact current-attempt/source provenance, terminal failures, receipt TTL and renewal remain enforced. Duration is reported for issue follow-up instead of becoming an artificial headroom eligibility gate. Published base601 measurements stay immutable; planning overrides use qualified M2 measurements.

Validation: directly affected contracts and one real candidate CI; additional work requires a concrete failure. Existing release provenance has no PR-tree reuse seam: exact push/master checks remain required, so this change does not substitute PR validation for post-merge release evidence.

### 2026-11-26 — Closed supervisor diagnostics and owned update refresh (#469, #468)

Problem: a failed native Compile operation can discard the supervisor result needed to distinguish parsing, process status, signal and transport errors. Separately, an age-only update marker can admit another refresh while its original worker still lives, and settings generation can overwrite an explicit refresh interval. These are distinct findings; the cause of previously observed suspended or orphaned Windows processes remains unknown.

Decision: retain a closed, bounded Compile diagnostic in cleanup, with status/signal, whitelisted categories and byte count/hash instead of raw supervisor content. Preserve literal environment-prefix handling and ordinary Run results. For update refreshes, use the existing process lock with a private cache directory, a fixed `.refresh-v2` protocol and an owner nonce. A live PID, EPERM, an unobserved owner or a pending child does not authorize another launch; only observed ESRCH permits reclaim. Release only the matching nonce, install the error listener before publication, and detach after releasing the short guard. Keep the initial Windows mkdir retry from #483. Preserve any explicit `refreshInterval`, including 1, and omit an imposed default in new settings. Unknown legacy markers remain untouched; one overlap with an older protocol is possible during transition.

Evidence and limits: injected Compile cases cover invalid JSON, exit status, timeout and foreign diagnostic enums without invoking a real compiler or provider. The lock suite, 44 update-check cases and 18 settings cases exercise ownership, refusal, legacy/manual markers and detached-render behavior in private fixtures. A completed parent test is not a global child-process join. This mitigates the identified refresh exposure and preserves diagnostics; it does not establish or repair the historical orphan cause. Required CI, publication and installation remain separate evidence.

## 2026-11-27 — Closed client-local diagnostics for native LIVE IPC timeout (#471)

The historical prepare/background/PostToolUse timeline identifies the hook's idle refusal and the later harness stop, but does not identify the expensive operation or prove where the server was blocked. The original SDK/CLI integration remains unverified. Increasing the idle budget, caching authority, or changing handoff/ACK policy from that correlation would be speculative.

Keep `native-host-live-ipc-cap`, the 20000ms idle timer, stdout `{}` and exit 2. Attach only a versioned client-local observation: `envelope-not-queued` or `envelope-queued`, based on the existing flag after the local envelope write returns. A queued envelope does not prove server receipt, an ACK, provider activity or completed admission. The genuine hook preserves the code on stderr's first line and may append only that exact closed diagnostic. Data-descriptor/schema/enum checks reject getters, inherited/extra fields and arbitrary payload; projection or diagnostic-write failure cannot replace the original refusal.

The directed tests invoke the actual relay timeout callback with synthetic socket/timer doubles and exercise the existing private hook transport, including negative privacy/shape cases. Those fixtures do not establish LIVE/HMAC/SDK behavior. This is a diagnostic advance tracked with Refs #471; the original cause and integration acceptance remain open. No timeout, control client, cache, authentication, owner, process or publication guard is changed.

## 2026-11-27 — Bounded cache compatibility and review input reliability (#468, #485, #486)

Windows Node 22 can report device zero for a pathname stat and a positive device for the opened descriptor. The update reader rejected that established compatibility case; with current nonce/PID refresh ownership, an unreadable marker can remain pending and the cache unavailable. Permit the existing canonical Windows pathname-only exception while keeping exact 64-bit inode identity and exact descriptor-to-descriptor comparison. Preserve private-file, generation, nonce, PID and marker guards. The older pre-v2 repeated-launch report must not be presented as the current marker algorithm, and this repair does not establish the historical suspended-process cause.

Review planning keeps complete-file bins and explicitly marks estimates over the unchanged 4000-line challenger limit as non-dispatchable. Record their original files/indices under incomplete coverage before any single-shard shortcut, preserve scoping for eligible survivors, and never derive a global clean review from partial coverage. Planning line counts remain estimates; the actual serialized-diff guard is authoritative. No hunk engine or higher input cap is introduced.

Native review-fix acceptance treats an explicitly present non-plain rawResult container as caller input failure before location resolution, observation or publication. The caller supplies the parsed result object. A corrected object can reuse the same preparation without rewriting REVIEW first; missing rawResult retains the worker-failure path. The new input refusal publishes no per-item outcomes or inferred provider activity. Existing admission, per-item correlation, VCS proof and review hash conflicts remain intact.

Verification scope is the actual bounded reader under injected device/inode controls, private cache reuse, whole-file/mixed/all-blocked review planning and procedure coverage, and tiny multi-REVIEW Git acceptance/retry controls. Actual test, independent review, CI and delivery outcomes are recorded separately in the work receipts. No process census, historical-PID cleanup, paid probe, timeout extension, authority cache or claim of historical cause resolution is part of this decision.

## 2026-11-27 - Bounded crypt diagnosis and incomplete statusline input

Keep provisional storage refusals attributable to the observed child stage without revealing private input, output or command text. Preserve the existing DPAPI commands and timeout, refusal code and security decisions; add only closed diagnostic categories with synthetic controls for spawn/status/signal/output cases. This addresses the bounded diagnosis requested in #491 and does not establish the historical Windows storage failure's cause.

An already-running statusline must not wait indefinitely for a partially delivered stdin frame. Bound frame collection at5000ms and settle once across EOF/error/close/deadline, destroying only its own input handle when abandoning the frame. Preserve the original normal renderer suffix and resource/cache/ownership controls. This is a running-JavaScript lifetime mitigation for #468; it does not explain historical orphan counts, pre-JavaScript suspension or prove that any old process was recovered.

Current scoped verification: crypt diagnostic45 VM controls, input-frame16 controls and resources/EOF65 checks pass. One actual owned Node statusline child with stdin intentionally left open joined naturally exit0 in5118ms with no output and no parent EOF/kill; the suite and source snapshots remained unchanged. VM controls are not OS/DPAPI/provider proof. Final source integrity, independent generated-data review, required CI, normal merge and publication/install remain separate gates.

## 2026-11-27 - Preserve Native eligibility while bounding external review input

Independent review of Pedro's PR489 found a unique correction: oversized policy metadata describes the external Codex/Gemini4000-line input guard and must not suppress an otherwise eligible Native Claude review. Reopen485 and integrate the author commit4ba6 by a real normal merge, preserving the stronger production/input safeguards and current generated data already delivered by490. Resolve incoming files explicitly, then port the Native eligibility/blocked-count contribution; no old max_lines override or model alias is adopted.

Dispatch eligibility now receives the actual engine. Native Claude may review a whole-file4500-line shard through its existing agent contract; Codex/Gemini remain blocked and the actual XLLM4000-line guard is unchanged. The documented blocked counter drives all three clean-result paths. A Native fallback covering one external shard must not erase other blocked or unavailable original scopes; missing rows remain uncovered on every engine.

The focused cost-policy module passed29 cases, exercising both actual documented helpers for Claude4500true, external4500false, all3900true, missing rows and retained external blocked scope after one Native fallback. The existing injected actual XLLM4001 refusal/4000 acceptance remains in that module. Earlier four runtime checks for491/468 remain qualified; their exact production posts are unchanged. The superseded candidate CI was cancelled explicitly for this confirmed correction, never relabeled as PASS or stopped for elapsed time. Current Source audit, nominal ownership and independent incremental data review remain separate final checks.

## 2026-11-27 — migrate only the recognized legacy statusline entrypoint

The released Core statusline can be current while Claude still invokes the historical flat copy from `~/.claude/forge-statusline.js`. The updater deliberately preserves existing operator settings, so copying the fixed runtime alone did not repair that active entrypoint.

Claude updates now recognize only the exact historical command and use a migration-only path before the normal enable assignments. It replaces only the direct JSON command token after a single-field semantic check, preserves every other byte/property including explicit refresh intervals, and never runs the permissions/hooks enable merge. Custom, unsupported or ambiguous settings stay preserved and are reported separately from Core installation. This partial migration does not adopt the entire settings file into Forge projection ownership.

An admitted migration requires a regular single-link target, guarded identity/hash rechecks and an exclusive byte-exact backup. Dry-run reports its plan without writes. The existing Windows pathname-device-zero exception is confined to path-to-descriptor checks; open descriptor identity remains exact. The command resolver receives the installer's selected Forge/user homes, and the active target is checked against the maintained Core script bytes.

Verification targets the actual restricted CLI and installer fixtures, with conventional/relocated homes, preservation, ambiguity, links, backups, drift and identity failures. The unchanged detached update provider separately completed one real private offline refresh cycle with one child, actual close/JOIN, equal cache and no warm-cache spawn. That observation is not a repair claim for the historical Node22 orphan/Suspended sample. Keep Refs #468 and its residual historical-cause limitation; do not perform age/PID-based process cleanup.


## 2026-11-27 — PR495: custody of code state before a refused native preparation

A legacy standalone request has an implicit code root at cwd. Refusing only explicit roots allowed a same-session failed/provider-called preparation to release its owner fence without measuring that equivalent root. The correction reuses the canonical root census, worktree/index snapshots and current opaque observed-session cap: before the first receipt/provider it seals the measured state digest in the original binding while preserving token/generation. The receipt carries bounded state data, and settlement checks the original seal, request/dispatch/generation, unchanged current code and protected owner/receipt both before and inside close. The original join/reconciliation and retained-candidate controls remain.

A failed legacy receipt without that original before-state stays quarantined; it is never backfilled. Generic/no-window/provider-false paths retain their shape/policy, and the native receipt remains within8MiB. Private fixture checks passed for implicit/explicit unchanged release, cwd/index and post-proof drift, missing/tampered state and generation mismatch, actual child creation after sealing, prestart behavior and canonical recovery measurement. These are host/fixture results, not provider or genuine LIVE acceptance. PR494 ancestry/prestart work and Pedro authorship remain preserved; no global preferences, Native milestone state, merge or installation is changed by this maintenance unit.


### Native Agent input materialization (bounded proposal, I6 unverified)

The live producer issues short nonce-bound Agent arguments and retains immutable full sealed arguments in its canonical current channel. The authenticated PreToolUse client verifies that fixed local file, ACL/no-links, bytes/hash and current attempt/request/session/PID/source/claim generation; its existing authenticated request carries raw and effective identities separately. The owner admits the current one-use tool ID only after the existing exact Original PostBash prepared handoff. Empty auto-background stdout and Read(taskfile) confer no handoff authority.

ACK 2048 bytes and queued 4096 bytes remain unchanged. Generic Hook output stays 16384 bytes. A new private-provenance AgentInput output role permits only the authenticated local updatedInput, bounded by the existing 1048576-byte body cap. PostToolUse and Agent result must match the full effective sealed input exactly. Legacy full arguments retain strict exact matching. No timeout, lease, S0, model preference, Native docs or cross-turn cache changes. SDK capability evidence is synthetic and does not establish Forge admission or I6.


### Synchronous protected-owner filesystem reads

Problem: the same canonical owner census performs two complete streaming passes over up to20,000 entries. A frozen-owner Node22 prototype produced identical19,972-entry maps. Four readers took2.484s; one separately authorized warm serial control took10.998s. An earlier434.522s serial outlier is not used to attribute causality. Cache/order remain qualified, and no Native preparation-time or I6 result follows.

Decision: keep protectedSnapshot(root) synchronous and success semantics; use a fixed private spawnSync filesystem helper only for larger trees. It coordinates at most four one-shot readers, each64KiB, with ALL first digests/FD closes before ANY second-pass observation, then checks every identity/name set/full digest again, awaits all exits and rechecks directory identities/name sets after them (no third byte pass). Source SHA pins include both private helpers and are checked before/after. Runtime/host flags, Node permission contexts, preload paths, Electron/non-Node hosts and small trees retain fresh original serial behavior. Only closed supported parallel unavailability or bounded-output transport unavailability may fall back to a new complete serial snapshot; FS/instability/link/type/source/protocol errors never do.

The private nonce/root/source-bound stdin role is16KiB. Final map output is8MiB, plus at most1MiB/4096 non-authoritative progress frames; these are new FS-only transport bounds, not changes to Hook or NativeRPC budgets. The real private stdout pipe is the parent-liveness channel: bounded1s progress, EPIPE/closure cancellation and awaited reader exits; no PID/TTL watcher, persistent pool, generic SAB, cross-call content cache or public routing option. OS-level stuck I/O can delay termination; this is not an immortality-zero guarantee. Existing filesystem refusals and the20k cap remain; concurrent first-error ordering may differ. JSON carries filesystem data only, never Forge authority.

### Bounded Windows verification compilation grace

Allow one bounded60s compilation grace before any requested verification command. Real CI observed Compile ETIMEDOUT/SIGTERM at15.132s with no output, while the exact original group passed once locally on Node22.23.5. Underlying delay remains unknown; keep Run/command deadlines, fail-closed cleanup, diagnostics, cache and every authority gate unchanged. The additional45s worst-case wait is mitigation, not a root-cause claim. No new Native Original, model, lease, S0 or requested-command budget is introduced by this decision.

### Private Native leaf creation and synchronous IPC binding DATA

Observed Windows CI rejected a newly created locator leaf: its owner did not match the current user and its DACL was not protected. The operating-system default-owner cause remains unknown. Initialize only four exclusively created private roles (ingress key, owner locator, sealed invocation and Agent input pointer) with fixed FileSecurity current-SID ownership and protected single-user DACL. Validate the private parent and its identity before wx/O_EXCL creation, then validate leaf identity, links, ACL pair and exact bytes after initialization. Existing leaves are never repaired. The existing protect action remains restricted to empty directories; no arbitrary existing-file ACL operation, authority grant or bound increase is introduced.

After a genuine foreground preparation succeeded, status timed out at the unchanged20s socket limit and repeated Stop-hook feedback; no Agent/I6 followed. The IPC binding phase now derives its tuple from one complete synchronous window/context/request observation instead of two consecutive equivalent constructions. Each side of a socket wait obtains a new observation, and both S0 checks around the spool/Profile write remain. This removes duplicate sampling within one phase, including the second opportunity to detect an external filesystem mutation during that short synchronous interval; it introduces no cache, borrowed authority, cross-await frame or skip flag. Static counts and providerless fixtures establish the reduced repeated work, not a20s response guarantee, real IPC/SDK admission, or I6. Sender, source, request, actor/claim, window, sequence and HMAC checks, ready/publication validation and all timers/caps remain.


### Native Original prepared publication boundary

Stage the exact Original prepared payload inside the invocation and publish it only after the supervisor has initialized its acknowledged lifecycle journal and installed the observer cleanup. The optional own-data subscriptionReady callback is administrative, strictly synchronous and void; it grants no Agent admission, work, join, terminal result or worker ACK. Its absence preserves the previous adapter path. Existing deadline/liveness checks run before publication, and errors retain the normal finish/dispose behavior. Bridge closure checks bind the staged payload to its current channel, handle, active subscription and identity; payload hashes/bytes and all downstream handoff, source, claim, window and HMAC checks remain. This addresses publication ordering; providerless fake-clock/DATA tests do not prove a20s response, Native SDK admission or I6. No timer, cap, budget, lease or authority predicate is relaxed.

### Protected owner snapshot entry capacity

A genuine bootstrap refused execution-protected-snapshot-limit before creating native input or preparing an Agent. One content-free census after authenticated retirement counted20004 owner .gsd entries (18455files/1549directories), above the prior20000 bound. Increase only the finite entry/job/global-index capacity to32768 across serial enumeration, private FS helper, parent reply validation and reader, with transitive source pins updated. All observed names/types/links/stat/identity/content checks, two complete byte passes/global barrier/final directory check, four one-shot readers/64KiB buffers/parent-liveness cleanup and host restrictions remain. The8MiB result/9MiB aggregate pipe and every other byte/timer/lease/budget/claim/window/authority bound are unchanged. This is a resource-capacity increase, not a cache, ignored path, borrowed authorization or timing/I6 guarantee.

Historical census/serial anchors remain immutable at20000. Three current consumer tests assert exactly one32768 serial bound, then normalize only that literal back to20000 for the full historical SHA anchor; the dispatcher pin remains unchanged. The process-tree consumer adds one measured cumulative recipe, retaining all240 prior recipes. Owned FS-only real20001-file/boundary tests and pure pin-block DATA qualify the behavior; they are not a real Native SDK or I6 result. Existing Win2 barrier assertion/cleanup remains; its bounded failure-only TEST diagnostic records closed facts without claiming the original CI cause.


### Native live IPC local timeout facts

Preserve the strict legacy two-field IPC diagnostic and accept one exact five-field form with three booleans: connected, header_written and challenge_verified. They describe only the current sender socket callback: a connection callback ran, the local header write returned, and the expected challenge passed local validation. They do not prove remote receipt, queue admission, handoff ACK, server progress, successful worker execution or I6. Reject unknown fields, wrong types, accessors and inherited payloads without evaluating getters or exposing raw errors. Bridge safeError and the rendered Hook preserve this bounded projection only for the existing IPC-cap error.

A genuine preparation reached prepared, but its correlated PostBash hook refused envelope-not-queued and no Agent was called. The precise connection/header/challenge boundary remains unknown in that historical error. This change retains future local facts for diagnosis; it does not claim to fix the timeout or attribute it to repeated inspections. Socket20s, protocol/HMAC, Source/request/claim/session checks, both S0 checks, spool/publication gates and every worker/lease/model budget remain unchanged. Focused providerless fixtures cover legacy/new shapes, local states and safe refusals; they do not establish real Native SDK admission or I6.


## 2026-11-29 — One local transaction census for ordinary pending validation

Reuse one complete canonical transaction-record discovery within each synchronous nonbatch pending validation. A narrow primitive identity operation re-reads the real BEGIN and its exact checksum/unit/milestone/host/owner binding, then evaluates pending transactions, incomplete lineage, the fresh lease, and only then verified failure consumption. Keep public standalone projections fresh and batch cohort handling unchanged. No caller records, skip flags, retained cache, new mutex, timeout or resource-limit change. Each later call re-discovers current records.

This is a coherent local read observation, not an atomic snapshot: duplicate external sampling inside one call is removed; no authority is retained across events, awaits or writes. Genuine profiling attributed1874.969ms to validatePendingSingle within2864.326ms of one assert subtree; this one sample justifies the bounded count reduction, not an IPC20s, cold-load or Native/I6 guarantee. Source Node22 discovery selection verifies one census, real BEGIN/ledger/lease freshness and strict API inventory, with separately qualified DATA priority/lazy-failure cases. Keep existing record integrity and refusal precedence; unaccepted Main document drafts and claim baselines remain preserved.

## 2026-11-29 — Authenticated Native hook ACK tolerance and broker refusal evidence

A genuine functional prepare returned normally, but the correlated PostToolUse:Bash client reached its idle cap after verifying the challenge and sending the authenticated envelope locally. This does not prove remote queue admission or acknowledgement. Re-arm the existing socket idle timer to90seconds only for authenticated pre/post traffic: on the client after challenge binding/MAC validation, and on the server after envelope MAC and bounds validation. Keep initial20seconds, live-control and every other phase unchanged. Authentication, Source/actor/session/claim/window checks, two S0 observations, spool, completion handling and worker budgets stay intact. The additional ACK tolerance is an operational bound, not a latency/root-cause fix or proof of SDK admission/I6; scoped socket/clock/OS DATA tests retain that limit.

For issue516, retain closed metadata of the fixture synthetic children's exit/close events and a separately labelled numeric-PID visibility probe only after the original broker-barrier-writer-live refusal. Preserve the original refusal and cleanup. A visible numeric PID is not process identity, a joined-writer/barrier attestation or an established cause of the historical CI failure.

## 2026-11-29 — Synchronous Profile launch-admission validation

The genuine Agent pre-hook reached an authenticated local IPC send but did not receive its reply within the ACK tolerance. Static code inspection and existing observations identify repeated full current-state validation inside assertLaunchAdmission; they do not attribute the complete timeout or prove a latency target. Reuse the existing private synchronous withProfileOperation ENTRY/finally-EXIT boundary and already validated row projection while retaining sealed intent, request and live execution-admitted checks. Both boundary observations and the next operation stay fresh. No caller records/flags, new exported authority, mutex, cross-call cache, cross-await frame, timer, IPC protocol or worker-budget change is introduced.

The existing Profile TEST file checks the reduced current-state observations, following-call freshness, sealed/live-admission refusals and cleanup when state changes. Its providerless context/OS DATA is not genuine SDK admission, worker completion, an ACK90 latency guarantee or I6. Main11 drafts and their original claim baselines remain unaccepted and preserved.

## 2026-11-29 — Same-child active Stop and Request synchronous refresh

The genuine SDK child completed after its three Read requests were rejected before execution. Two authenticated SubagentStop observations carried the same child/type/session and empty background tasks/crons; the second explicitly set stop_hook_active=true. Preserve all identity, started, pending, tasks/crons and returned guards, while making only this already-stopped same-child active Stop observation idempotent. It creates no Agent return, joined worker, acceptance or publication authority. Parallel Read order remains refused.

Request channel validation previously invoked the same canonical owned-channel refresh twice without an intervening callback, getter, mutation or await. Retain the genuine first refresh and frozen own-data projection, remove only the immediate duplicate, and revalidate independently on each following call. No cross-event cache, timer/worker-budget increase, protocol change or new exported authority.

Existing Profile FILE, Request synchronous-prelude and Bridge IPC diagnostics are scoped providerless checks. TEST lifecycle DATA now uses the exact complete production initializer, preserving assertions and guards. These checks do not prove prechallenge latency, LIVE admission, Native worker join or I6. Original Main11 drafts and their baseline/claim history remain preserved and unaccepted.

## 2026-11-29 — Read-only overlap within the closed Native profile

The closed Profile permits an individually admitted Read while only Reads are pending. Write remains exclusive until its validated Post, IDs remain unique across pending/completed, and the existing combined1024 bound stays unchanged. Each Post validates its own tool/input digest/response/path before consuming that entry; out-of-order Read completion uses the existing Map. Stop still refuses pending operations. Filesystem, claim, session and child checks remain intact. Greater possible Read concurrency can increase resource peaks and grants no atomic multi-file snapshot.

This is semantic observation order only: Bridge retains its single active socket/ingress-busy, connection/body/envelope and timer guards. The existing Profile TEST delivers three Pre events individually and completes B/A/C; it does not prove acceptance of simultaneous SDK header connections, throughput, historical latency, Native join or I6. No transport queue, retry, timer or parallel Write relaxation is introduced. Request52fb and Bridge8258 are unchanged; Main11 drafts and original claim baselines remain preserved.

## 2026-11-29 — Bounded local prechallenge timing

Retain optional typed timing DATA in a private WeakMap ring of at most16 observations per live channel. The original header currentChannel, binding and challenge/key operations run exactly once in the same order; timing and snapshot failures never replace the original result or refusal. Only already-existing live-observation admission metadata and failed-checkpoint details receive snapshots. Summary JSON is bounded to4096 bytes plus its enclosing field framing, still consuming existing spool/terminal limits; no extra durable write is introduced. Request/Profile, exports, protocol, safeError, HMAC, single active socket, connection/body/envelope limits and all timers/authority guards are unchanged.

The existing Source IPC DATA family passed313ms with actual header/serve/retain/checkpoint bodies and real HMAC, verifying counts/order, bounded privacy, existing writes only and original exception identity. Socket/clock/owner callbacks are DATA. Timing starts at the server header callback and excludes earlier kernel/event-loop queue wait; key time includes the original challenge/key validation, not pure ACL cost. Without a later original admission or failed checkpoint the ring can remain memory-only. This observation does not establish historical cause, latency improvement, SDK delivery, Native join or I6. Main11 and original claims/baselines remain preserved.

## 2026-11-29 — Exact Read optional count schema

Accept the installed Read tool optional offset (safe integer >=0) and limit (safe integer >0), retaining required file_path, unknown-key refusal and the exact Write schema. Both original path checks and the full input digest remain bound across per-ID Pre/Post; changing an option after admission still refuses. No transport, HMAC, concurrency, lifecycle, timeout or authority guard changes.

The exact reviewed Profile and TEST posts reuse one existing owned DATA family (152ms, exit0), with original module filename/dirname and unchanged dependency pins verified after Source CAS. This is qualified Temp evidence, not a new Source test, real filesystem authority, SDK delivery, Native settlement or I6. Main11 and original claim baselines remain preserved.

## 2026-11-29 — Authenticated lifecycle ACK phase alignment

Use the existing finite90s authenticated ACK wait for SubagentStart/SubagentStop as well as Pre/PostToolUse: client rearm follows valid server MAC and exact challenge binding; server rearm follows envelope MAC, binding and capture bounds. Initial challenge, root Stop, other phases and live-control remain20s. Single active socket, connection16, unit/lease deadlines, fresh owner/source/request/claim authority, two protected activity checks, HMAC, sequence and spool guards remain unchanged. No queue/cache/export/protocol or worker budget changes.

Existing retained c149 DATA showed lifecycle challenge-to-admission already21591ms before Profile/ACK; Read1 challenge was875ms after client timeout. The exact proposed posts passed ONE existing IPC DATA group149ms with independent client/server timer/close turns, original HMAC/header/client/server and Profile Stop branch. It covers late Start ACK before modeled Read, repeated Stop, initial20/badMAC/binding/lease/90cap and overlap remaining refused without releasing active ownership. Owner/OS/profile authority callbacks and modeled SDK sequencing are explicit DATA. This does not establish actual SDK delivery, future latency, parallel header support, worker join or I6. Main11 and original claim baselines stay preserved.

## 2026-11-29 — Attempt-local serialization of Read hook transport

Serialize only Read Pre/Post hook socket transactions with the canonical async process-directory mutex, before connect. The directory is the existing protected per-attempt authentication directory, separate from the Owner snapshot and channel spool. No new Owner/GSD layout is created. Async external-directory acquisition requires explicit process ownership and disabled stale recovery; finite attempts and an absolute acquisition deadline are bounded by the observed protected window and actual current unit lease. Reobserve window SHA and lease generation/token/expiry after waiting, before connect; no authority is cached or granted by a mutex. Crashed attempt locks remain fail-closed and are not reclaimed by TTL or bare PID. Release checks the exact generation/token and waits for local socket close, preserving an original failure.

A module-private same-socket callback frees only an ordinary completed authenticated server transaction after retain and the second ingress assertion, before its signed ACK; delayed old close cannot clear a successor. Pending completion/ready paths retain their existing ownership. Agent, Write, Bash, lifecycle, root Stop and live-control are outside the Read mutex. Claimed paths, Write exclusivity, per-ID input digest, sequence/HMAC, source/actor/request freshness, single active transaction,16 connections and initial20/authenticated90/unit deadlines remain. This serializes hook transport, not model tool generation, and changes no six-field Agent arguments, model/defaults or SDK binary. Scoped DATA fixtures and source evidence do not establish actual SDK completion, future latency, Native signed join or I6. Main11 and original claim baselines remain preserved.

## 2026-11-29 — Owned child terminal identity for cohort joins

A cohort joins its exact attached ChildProcess using the private pinned PID, lexical exit event and matching terminal exitCode/signalCode. A later numeric process.kill(pid,0) visibility result does not identify that original writer. Both response anchoring and signed barrier checks, member scope joinWriter and top-level joinWriters use the same ownership rule. Missing/live/foreign/PID-drift/event-field mismatch remains refused; no-start, member registry, response anchors/outcomes/signatures, unknown descendants, cancellation and existing grace/kill bounds remain intact. No new export, timer, retry, OS census or WMI dependency.

Two scoped owned synthetic cases exercise the broker and real runCohort/joinWriters route. Broker passed/CLI0; Process case passed1/failed0 but finalCLI1 came from the host confinement exit reader rehashing a fixture file already deleted by cleanup. That original aggregatefalse and incomplete Process import inventory remain explicit; Root accepted qualified exact-byte reuse, not a fabricated CLI0. This does not prove hosted PID reuse, historical Windows handle cause, whole unknown process-tree closure or Native I6. Runtime rows first appear in current170 with authentic BASEd95 bytes proved equal to Git20fc preimages; prior168 capsules/history/239 recipes remain immutable.

## 2026-11-29 — Authenticated Native hook ACK waiting

The authenticated PreAgent hook in R5 exceeded its90 s inactivity allowance after challenge verification and local envelope submission; this did not establish remote ACK, worker dispatch or I6. Increase only the existing authenticated pre/post/SubagentStart/SubagentStop socket rearms to180 s after the original authentication/binding/envelope bounds. Initial challenge, root Stop, other phases and live-control stay20 s; active1/connections16, both protected-owner activity checks, HMAC/source/actor/claim validation, completion-pending0 and shared unit/worker deadlines remain unchanged. No lease or unit-budget extension is granted.

This adds90 s of configured waiting/occupancy before some authenticated refusals; it is an operational tradeoff, not a performance/root-cause fix or an end-to-end180 s guarantee. Profile ENTRY optimization is deferred. One Node22 existing IPC DATA selector passed1270 ms on the exact Source posts, including100 s late ACK,180 s refusal, lifecycle95+6 s, invalid MAC/binding/lease and existing Read serialization. This is not provider/SDK acceptance or I6. Refs #471.

## 2026-11-29 — Separate local-header handshake waiting from authenticated ACK waiting

R7 prepared normally but the PostBash client refused before challenge validation: connected/header-written true, envelope not queued. The retained server timing recorded header4976 ms, binding14435 ms and key1026 ms, total20445 ms; its key-complete timestamp was3474 ms after the client hook refusal. This locates the observed failure before MAC authentication without proving an exclusive end-to-end cause.

Only the client rearms to60 s after writing its canonical local header for pre/post/SubagentStart/SubagentStop. This is local enqueue, not remote validation. Initial connection and root Stop/other phases stay20 s; verified challenge MAC/binding still transitions to180 s. The server is byte-unchanged, including its original20 s timer, active1/connections16, both activity checks, current authority/claims/lease, HMAC, completion-pending0 and shared unit1800/worker deadlines. Pre-MAC client occupancy can increase40 s; no lease extension or end-to-end60 s guarantee is granted. Profile optimization remains deferred.

ONE Node22 existing IPC selector passed1001 ms on the exact Source bytes: modeled late challenge28.853 s, handshake cap60, no-connect/rootStop20, bad MAC/binding without180, authenticated180, independent server/client clocks, late Start ACK before modeled Read, lease refusal and existing Read serialization. Closed DATA fixtures are not actual SDK/Native acceptance or I6. Refs #471.

## 2026-11-29 — Read allow_large ABI compatibility and personal-store Windows publication mitigation

Current local CLI Read tools/list proves optional BOOLEAN allow_large. The R8 primary failure was the Profile closed-key rejection before the worker Write (which was also typed-prehook rejected); Native I6 and the two draft docs remain unaccepted. Allow only that optional boolean on Read, retain the full Pre/Post input digest, count/path/claim/response MAX_INPUT2MiB, unknown keys/pages and Write restrictions. No Source Main11 or private namespace change is part of this maintenance. Refs #471.

For #519, retry only personal context publication rename on Windows EPERM/EBUSY, at most3 attempts with50/100ms waits. Keep one mutation callback, one wx temporary file and the same acquired lock; revalidate paths to the identical root/file and actual lock ownership before EACH rename. Other errors, ownership loss or boundary change refuse immediately; third failure preserves the prior store and existing temp cleanup/release. No destination unlink, lock reacquisition, callback/CLI retry or calibration-runtime retry is added. Additional lock occupancy is bounded150ms plus guard/rename work; this is a mitigation, not a proved common root cause.

Calibration concurrent-test diagnostics are failure-only index/committed boolean/closed busy|binding-invalid|unavailable|unknown; raw commit and original allowed-result/idempotent count assertions remain. Calibration incident root cause is UNKNOWN. Actual Node22 Source file checks: Profile461ms, Personal corrected external TEMP1597ms, Calibration1021ms CLI0/stderr0. The initial Personal CLI1 and isolated976ms continuation are retained as caller fixture-environment evidence; no assertion/runtime workaround. Shadow-platform rename DATA does not prove actual Windows syscall contention.

Distribution adds the three #519 files as first-seen Source rows now179/139/39/241, authentic BASEd95 before/after inventories equal current Git1e75/CAS backups. Preserve the existing176 capsules, history231 and241 recipes; README generated counts update only. No retrospective coverage is claimed. All14 payloads remain dated historical context4.52.10 with qualified byte reuse; no renderer or fresh Native/provider acceptance.

## 2026-11-29 — #520 deterministic ready-before-ignored-interrupt TEST fixture

Peer turn/start logging alone does not prove that the client consumed a turn ID before its spawn-time deadline; the CI incident internal root cause remains UNKNOWN, not labeled a flake. Keep the AppServer runtime byte-unchanged. Only the interrupt-ignored TEST uses a private tracked copy with the ORIGINAL ceilingError/terminateTurn callback captured: injected clock stays0 until actual public turn/started, then advances to the configured ceiling and fires that callback. The existing owned ChildProcess spawn tracker is preserved. A failure-only independent Promise.race guard covers startup20s and Ready20s+configuredgrace, armed before fire; rejection precedes best-effort abort and cannot pass as timeout/grace.

All original ignored timeout-message/grace-expired/turnId/process-group assertions remain, peer order/params strengthen, and testTimeoutKillsGroup remains byte-identical with real spawn-time backstop coverage. No production export/timer/queue/cancel contract changes. Actual ONE Node22 AppServerFILE CLI0/43559ms/stdoutok; established141B owned-child cleanup diagnostic qualified, outer caller empty-stderr assertion1 retained separately. Prior Profile461/Personal1597/Calibration1021 results reused after exact code/dependency rehash; no other families repeated. Source9 original179 proof/manifests remain historical and intact; final179-row derivation adds no membership and no render. I6 is still not inferred.

## 2026-11-29 — Completed Agent resumability compatibility (#471)

Installed CLI canContinueAgent describes availability of follow-up messaging, not whether the Agent is unfinished. Accept both boolean values while retaining the required closed field and all independent completed status, original agent/type/effective prompt, pending0/started/stopped, tool ledger/usage/model/signature/content/result-contract guards. R9 refused specifically because this capability was true; its saved canonical result parses as valid partial, not invalid JSON and not a replayable receipt. The retained D1 Write remains unaccepted delivery evidence; D2 is still pending. No draft adoption or claimed Native/I6 success.

One existing Profile full file passed326ms with true/false, invalid closed types and independent identity/prompt/lifecycle negatives; no new family or live model run. Canonical distribution179/139/39/241 preserves capsules/history231/14 dated context4.52.10 with no new membership or render. Timers, budgets, fresh authority, original claim/baselines and R9 observed poststate remain unchanged.

## 2026-11-29 — Coordinate Native Write filelocks and publish bounded documentation (#471)

The ordinary Write hook must not create unexplained protected-owner metadata before authenticated Native admission. Defer only a fully bound genuine Original Write with required fail-closed Native Pre, then use the unchanged canonical filelock namespace and token/generation ownership inside the private live activity ledger. Keep claim/path/BEGIN/lease/process/settings checks, fresh ENTRY/EXIT authority and unrelated protected changes refused. Disabled preference and ordinary fallback remain; partial GUARD_RELEASE_FAILED stays tracked/held, never fabricated rollback or S0 exclusion.

The existing new owned interoperability case passed2036ms with actual canonical filelock/protected snapshot and explicit synthetic process/BEGIN/window DATA facades; exact five Source posts reuse that scoped evidence. Two preceding fixture setup failures (extractor boundary/YAML quoting) remain honest failures. No full IPC/Bridge/Hook family is claimed fresh or passed, and no paid Native trial was repeated.

Source documentation is explicitly host-authored/reviewed: only the D1 Bounds paragraph target and bounded Native unreleased CHANGELOG entry, preserving every newer Source history line. Main prior genuine D1 Write9bce remains separate, Main D2f5b3 was actually Root host-authored, and future Native D1 output is not preapproved. Initial/rootStop20s, localheader60s and authenticated180s retain all gates and shared1800/1860 budgets. Native join/ACK/I6 remains pending independently of Source publication.

One final canonical179/139/39/241 derivation preserves all capsules/history231/14 dated context4.52.10 payloads without renderer invocation or new membership. Hook Source changed, so inherited Hook/render observations are historical only; no current render equivalence is asserted. CI, merge, private installation and human UAT remain separate actual outcomes.

## 2026-11-29 — Resolve ordinary Hook Owner and retain current rendered identity (#471)

Resolve the canonical Owner from the actual ordinary hook task cwd/session before private Native filelock deferral. Keep exact window/BEGIN/claim/lease/target checks and ordinary fallback intact. An exit2 refusal sends its existing diagnostic on stderr. The scoped regression separates actual descendant task cwd, Owner root and physical CodeRoot; the existing first forced-push guard retains exit2/no-rewrite and asserts stderr. These two selected cases passed in one actual Source execution; no full family or Native acceptance is claimed.

The current Hook is measured through the actual canonical per-file header and exact two manifest targets. Preserve all14 dated rendered payloads and append only an exact current Hook capsule that composes into the unchanged historical projection. Previously installed Hook outputs remain separately qualified historical observations, never relabeled the newly changed Source Hook. Preserve all179 prior capsules/history231/241 literal recipes. The existing Rewrite test first enters the catalog with its authenticated BASE/Git2068 preimage53d449, producing180 rows/140 sources/39 consumers and the necessary README count updates. One canonical successor derivation and one affected projection regression suffice for this metadata/test delta; no full renderer, private installation or broad consumer suite. Native join/I6, CI, merge and installation remain separate outcomes.

## 2026-11-29 — Bound Native Owner protection across preparation and execution (#471)

Only an authenticated NativeLive relay derives Owner protection from min(canonical preparation cap, resolved worker allowance) plus that worker allowance and ONE60s grace, capped at the existing91min maximum. Standard live protection is61min; nonlive standard remains31min. Worker route1800, Supervision and Journal deadlines are unchanged. The protected deadline stays fixed: no rebase/revival, no promise of a full additional worker allowance after Prepared; at max90 the composite_covered flag is false.

The existing canonical lease fakeclock focal passed387ms against the actual private Activity derivation and actual lease implementation, covering old31min refusal, bounded61min, exact expiry, foreign ownership, fixed borrowed handle, max91 and unchanged worker route. Exact runtime/test post bytes and dependencies are reused after Source CAS, with no full family or paid Native trial. Source documentation changes only the Bounds paragraph; Main11/D1 prior genuine9bce/hostD2f5b3 and original Native baseline remain preserved.

One final181/141/39/241 derivation promotes only the existing LeaseTEST with authenticated BASE/Gitf221 preimage5fee and updates README counts, preserving old180 capsules/history231/14dated and exact currentHookb9a82 refresh capsule. Hook source/header dependencies and projection functions are unchanged, so their prior actual qualified measurements/regression remain reused, not rerun. No renderer/private install/model/Native join/I6 is asserted. CI/merge/install remain separate actual outcomes.

## 2026-11-29 — Derive current Hook aggregate surface from its authenticated capsule (#471)

The individual current Hook projection was correct, while the current surface API still exposed the dated aggregate029b. Derive only current hooks after/projectGolden/readme values from the exact current_hook_refresh gzip b9a82, copies2 and authenticated SourceHook4260/renderer/manifest pins. The canonical source/copy aggregation gives raw and attributed1602; this is not an arbitrary digest substitution. Preserve historical surfaces029b, all14 dated rendered payloads, current Hook refresh and artifact projection.

The existing current surface API/readme regression passed39888ms against the proposed ownCJS/FOCUS in an external owned Source copy; exact candidate/dependency evidence is reused after Source CAS. No full SourceGuard, full family, header/renderer measurement, CoreAudit or paid Native trial is repeated. FOCUS is already a Source member and canonical producer-owned template, not a new consumer recipe. One final181/141/39/241/new0 derivation regenerates the two ownCJS PINs and FOCUS after row; README bytes/counts, all181 before capsules/history231/14dated remain exact. Runtime/clock commit a4be and Main11/Native82bde/current plan840892 are preserved. Native I6, CI/merge/private installation remain separate outcomes.

## 2026-11-29 — Keep the Read serialization TEST extractor inside serveLiveHook (#471)

The existing ReadClientSerializationData fixture extracted through the following relay declaration. Inserting ordinaryFileLockDeferrals between the functions made the VM wrapper include a top-level const and fail with SyntaxError before exercising the case. End the extracted server body at that actual intervening declaration. This is one TEST literal; runtime, authority, admission/lease/clock bounds and behavior are unchanged.

The original scoped112ms failure is retained. The exact corrected existing case passed768ms with unchanged Bridge/Lock/Lease inputs; reuse that result after CAS without another family/header/render/projection/clock/Native trial. Derive one181/141/39/241/new0 metadata successor for the TEST and this Decision. Preserve all181 original capsules, history231,14 dated payloads, current Hook refresh b9a82 and current aggregate1602; README unchanged. Main11 and canonical R12 retirement/current55259 are preserved. Hosted CI, Source merge, private installation and Native I6 remain separate outcomes.

## 2026-11-29 — Restore the native environment proxy before fixture cleanup (#471)

The owned file-lock DATA fixture reassigned process.env to a saved ordinary object, then deleted its temporary lab. Node22 POSIX os.tmpdir reads its native environment rather than that replacement object, so the later fixture tried to create a lab under a deleted TMPDIR. Restore the existing process.env object in place and assert the physical temporary root equals the prior base before cleanup. This is one TEST correction; runtime and all security/authority checks are unchanged.

Reuse seven distinct existing DATA cases: OwnerLocator completed its actual internal case in63458ms before a retained outer1 caller-only path comparison; the remaining six passed128566ms with corrected caller path canonicalization, original environment proxy and physical TMP guards. No full-family or hosted Linux PASS is claimed and no case is repeated here. ONE canonical181/141/39/241/new0 metadata successor changes only the TEST and this Decision after rows plus own2PIN/JSON. Preserve parent distribution-r2 current Hook ref/capsule/measurement, all181 before capsules including historical NULLs, history231/rendered14/surfaces/currentaggregate1602 and README. Main11/current Nativec1af/R13 retirement329515 and plan840 remain intact. Private ordinary Write exec normalization is a separately Root-authored operation, not a Source runtime change or Native join/I6.

## 2026-11-30 — Canonical live-control reference representation (#471)

On Windows the canonical shell emitter serializes an absolute attempt reference with forward slashes; Node retains that spelling in argv[4]. The client authenticated its raw argv digest while the receiver expected its native absolute reference, so an otherwise canonical accept was refused as native-host-live-control-source. Normalize only client argv[4] with path.resolve before its authenticated digest. Keep the receiver, exact command/flag/path shape, executable/SID/ancestry/HMAC/sequence checks and every timer unchanged.

The independent owned Windows Node/OS probe reproduced the raw mismatch and the repaired digest while a foreign reference stayed refused. One scoped existing Bridge TEST function now invokes the original client, emitter and receiver with real HMAC and explicit Windows OS/socket DATA facades; canonical reference passes and foreign reference fails. This is not real Native admission/publication or a latency guarantee. R15 background accept exited1 before the subsequent prohibited parent output Read; the20s Bash descriptor alone was not the terminal cause. Preserve all181 historical before capsules/history231/14 dated render rows and the separate unchanged current Hook capsule/aggregate. Main9, the genuine prior R14 D1 and host D2 remain preserved; Native I6 is still pending.

## 2026-11-30 — Preserve authenticated control work through its bounded ACK (#471)

The live-control sockets retained their initial20s idle timer even after verified HMAC and binding, while the four authenticated live-hook phases already allow180s. R16 retained a candidate and its admission after Source/ancestry validation before the control client timed out. Retention precedes parsing/profile admission and never proves a joined receipt or readiness; the later unsupported PostToolUseFailure event is separate.

Rearm only the live-control client after its verified challenge MAC/kind/command/reference binding, and the server after valid packet MAC plus binding/replay checks, before the unchanged sender/ancestry/capture checks. Both postauthentication waits use the existing180s bounded policy. Preserve initial20, all identity/HMAC/sequence/claim/activity/S0/unitdeadline checks and every worker/prepare/protection budget. One original client/server/receiver DATA group with real HMAC and independent clocks passed53ms:25s candidate work plus delayed ACK survives, invalid MAC/binding on either side remains on initial20 and refuses, foreign-reference refusal/key clearing are retained. Exact approved posts qualify without rerun after Source CAS. This proves the scoped contract, not actual Native timing or I6. Preserve Maina016/Git1449, R16 canonicalFREE/current004ea, history181/231/14 and the unchanged current Hook capsule/aggregate; no new render/private/model operation.

## 2026-11-30 — Bound owner-produced Native receipts as metadata (#471)

R18 retained a valid done result and passing owner verification, but publication failed at the immutable spool reservation: the ready record embeds protected_owner metadata of3278267 bytes while native-receipt used the2MiB input default. Its receipt reader/parser also used the1MiB worker-body limit. The full ready receipt was not saved; no exact ready hash/size or Native Ready/ACK is asserted. This is distinct from the earlier caller selector error; actual R18 capture passed with the corrected expected selectors.

Classify only owner-produced native-receipt alongside native-manifest at the existing8MiB cap, consistently at reserve/read/parse. Keep input2MiB, worker/candidate/return/IPC1MiB, checkpoint64KiB, aggregate16MiB, staging4 and all ORIGINAL witness, hash/path/dispatch/route/manifest/recovery, HMAC/OS/session/ancestry/claim/activity guards unchanged. Extend the existing manifest spool DATA case with real owner metadata in the retained local focal, nonlive fixture enrollment, ready-shaped receipt read/parser coverage and an unchanged ORIGINAL-witness refusal. Wire that existing case once into the normal/full CI cohort; partial, manifest-only and OS-failure paths avoid duplication.

One isolated original-function DATA focal passed736ms/Node22: old caps refused the actual metadata class; corrected owner receipt write/read/parse succeeded; >8MiB, other-role/type/staging/aggregate/hash/tamper guards and unbranded ready refusal passed. Exact Source posts qualify without rerun. This proves the bounded Source regression, not canonical publication/Native I6. Preserve R18FREE059a/currentc83, Maina016/Git1449/Contexte2a/plan840/currentprivateSettings4a and historical Source/private receipts. One181new0 metadata successor retains prior caps/history231/14 dated observations and current Hook capsule/aggregate; no render/install/version/model operation. Refs #471; genuine delivery remains pending.


## 2026-11-30 — Canonical Native hook registration matches the configured Ready path (#471)

R19 completed genuine Agent/owner verification/publication/readback/settlement/Ready/ACK on Windows with Sourcec5 and two separately retained private config repairs: ordinary PreToolUse/Write was direct physical Node exec-form (81acec), and the Native wildcard PostToolUse handler had timeout1800s (352ef/settings4a). Its actual PostBash1347646ms exceeded the documented SDK default600s. That proves this configured path, not the unchanged canonical registration or every host/default.

Canonical merge-settings now emits timeout1800 only for Native wildcard PostToolUse/native-live/post and direct hookExec(pre) only for ordinary PreToolUse/Write; other ordinary hook commands remain unchanged. Fresh enable and re-enable produce the same13 exec entries (12 Native bootstrap/live plus ordinary Write). Existing operator-only matchers, foreign siblings/group metadata and unrelated settings stay user-owned. No automatic installer/global configuration mutation or new migration framework is added. Existing installs use canonical merge-settings with the resolved intended CLAUDE_CONFIG_DIR/settings.json and reload the host; the installer alone preserves operator settings and is not hook-enable proof.

Native liveSources now validates a unique exact Node/hook/block NativePost handler with finite numeric timeout>=1800 before channel/window/Agent handoff. Missing/short timeout produces native-host-native-posthook-timeout-1800-required; missing/foreign/duplicate/async/invalid handlers refuse. prepare-budget remains about context/Bash allowance. The already-forked owner may still require ordinary reconciliation on prepare failure. Worker, Bash, IPC, composite protection, OS custody, claims, S0, ORIGINAL witnesses and publication/ACK gates are unchanged.

One scoped Source Node24 run passed in579ms/stderr0: existing merger R8 (fresh, legacy Write upgrade, post600 upgrade, exact13 exec, idempotence, operator preservation/removal), existing Bridge Pre/Post configuration DATA blocks, and the retained successful settings4a against the real guard plus missing/600 negative clones. No full family, installer/version, paid Native, renderer or runtime probe repeated. The independent code review2093613f qualified all four posts and prior extractor boundaries. Main11/genuine priorR14 D1/hostD2 and R19 six published artifacts/Ready evidence remain unchanged. New canonical-default behavior is scoped-test evidence; no new Native run or Task completion is asserted. Refs #471 until the normal reviewed Source/CI/publication/update delivery is complete.


## 2026-11-30 — Minimum PR checks and observed FULL packing: design and provenance before verification

The same nine required contexts remain enforcing. Three explicit PR-critical jobs execute the fixed23-suite catalogue plus existing Bridge manifest/spool scenario with real exit propagation; Offline stays independent. Tests aliases require the OS PR check and, on ci:full PRs, the entire matrix. Ordinary PRs require an actually skipped FULL job rather than a false PASS. Master/manual FULL keeps5Linux/5Mac/10Windows with3isolated workers. Release remains authenticated exact-candidate push/master CI+App: the three literal PR-only jobs must be present/skipped; every FULL/Offline/alias/App job must succeed. Closed needs-list parsing and one shared conclusion policy retain SHA/attempt/repository/job identity. No admin bypass or old-status reuse.

The new immutable profile carries60 retained suite profiles/20artifacts/2094passing observations (698weights per SO) from CI46341866680/cb520/Node22.23.5. Both toolPlan and executor use it. Old profiles, bound overlay guard, unit/cohort membership, baselines and cases stay unchanged. Those are dated planning weights, not current latency measurements or guarantees. The earlier fixed-start simulation suggested6m13.818s less physical tail; real queue/setup/contention may differ. No benchmark or full698 run is claimed.

VERIFICATION PENDING at this append. The first workflow-file attempt was blocked during issue463 import before its test body: Source YAML was already updated but the current catalogue still pinned the prior hash. The other eight planned files were unrun. This is caller ordering, not a demonstrated Forge product or test-body defect. Root authorized current provenance184/Own3 before consuming tests, with no test PASS assertion. All nine existing file bodies must actually pass after the updated guarded catalogue, then independent review must pass before commit. No require/guard stripping, fake9PASS or conditional test bypass. Windows local checks do not claim Linux/macOS alias Bash execution.

Provenance184/144/39/new3 preserves all181 historical before capsules,231 fixtures,14dated payloads, registry/private/surfaces and currentHookb9/aggregate1602. Existing unitsTEST first-seen baseline2d685 equals originalBASE/Git/backup; new profile/gates have no invented preimages. WorkflowTEST appends one exact cumulative literal after the prior241 edits, yielding242 with their prefix intact. The three own provenance outputs are preparation, never approval. Genuine R19 NativeReady/ACK/owner checks, Main11, settings and history remain independent preserved evidence. No Native/model/installer/header/render/CI was invoked by this provenance preparation.


## 2026-11-30 — Preserve release collector byte-budget diagnostics (#529)

Problem: all byte-limit branches emitted the same sanitized response-limit reason without identifying the exhausted cap or measured counters. A response abort could also discard the streaming measurement.

Decision: retain the existing reason code and every IO/time/publication bound. Attach a bounded response_limit object only from locally constructed errors: budget (per-response/cumulative/both/unknown), stage, request count, observed response bytes (null when unavailable), prior session bytes and both configured caps. Publish no URL, body, header, token or arbitrary transport-error property. Settle a measured streaming overflow before destroying the request so an aborted event cannot replace it. Unknown transport measurements remain unknown.

Evidence: the existing collector suite passed 27 contract groups in 1652 ms on Windows/Node24.14.1 with fake transport/clock. Added cases cover buffered and streamed per-response/cumulative/both limits, exhaustion before another request, abort ordering and malicious error properties. No hosted replay, CI, publication, installation or human acceptance is inferred from this local check. This diagnostic correction does not establish which cap caused the historical Release refusal.


## 2026-11-30 — Validate FULL once on the PR and reuse verified equivalent content after merge

Problem: a complete green PR followed by another full master validation repeats roughly forty minutes of work before publication. Priority-only PRs cannot supply full-suite evidence for a release.

Decision: every PR runs the unchanged twenty-shard FULL matrix by default, with explicit PR HEAD checkout in every job that runs Source. Manual events and push events without a complete proof run FULL. Priority and operational Offline checks always execute. A read-only job may skip the FULL matrix after merge only when authenticated GitHub evidence binds a merged same-repository PR to the exact merge commit, its two parents and HEAD, local base-to-HEAD ancestry, identical trees, reviewed CI workflow bytes, and the newest unambiguous complete successful PR run/current attempt with every expected job successful. Fork PRs and any missing/ambiguous/unavailable proof use FULL.

The release collector independently acquires and verifies the proof; job outputs, artifacts and serialized proof objects are never authority. It validates the actual observed layout: all36FULL jobs must succeed, or17jobs must be present with16real successes and only the literal unexpanded matrix placeholder skipped. Hybrid/missing/duplicate/arbitrary skipped jobs fail. A later available reuse proof does not invalidate a FULL layout already executed. Existing publication origin, App, IO/timeout and freshness gates remain. No new suite or shard is added.

Verification is pending at provenance preparation: seven directly affected existing contract suites and an independent final review must pass before commit. Fake GitHub/Git tests cover default FULL, ancestry/association/tree/workflow mismatch, latest/rerun attempts, coverage, proof forgery and collector integration. Hosted PR/postmerge/release effects require separate observed results; this change does not force a version release.


## 2026-11-30 — Preserve sidecar recovery custody and verify CI reuse against the supported PR schema

Issues532/535: recover the first retained active owner only through the existing live stopped-owner and scoped transfer controls while preserving the signed original begin/lease. Original token/session identity selects the consistency branch; it grants no authority. Bind a fresh deserialized linked request to the actual successor entry authority. Resolve plan/roadmap paths against the explicit caller cwd before reading or fingerprinting, without mutating caller options.

Issue533/PR534: retain Pedro's artifact-advisory implementation and require an owner-scoped bounded original snapshot, original eligibility/review/challenge, and live review attestation on both apply and resume. A stored advisory marker never grants approval. Source graph reads must remain physically inside the declared root, including intermediate ancestors.

Issue536: keep API2026 as the reader default. Permit API2022 only for an exact canonical same-repository PR-detail GET in the authenticated reader session, sharing the same counters and caps. Use it for both initial and freshness PR reads because API2026 removed merge_commit_sha. Preserve the exact merge identity guard and all release gates.

Verification at provenance preparation remains pending: six directly affected existing suites, independent functional reviews and final data review. The new532 regression covers bounded original-owner transfer, fresh JSON bindings and immutable custody; unchanged downstream434/436 and510 suites cover replay/completion separately. It does not claim a new end-to-end live provider run. A directed Claude fixture passed without a provider call; independent read-only536 evidence verified the real PR531 full-run reuse with the proposed reader. Hosted CI, merge, publication and installation require their own observed evidence. No suite, shard, timeout or byte cap is added or widened.


## 2026-11-30 — Fail closed on unavailable review input and measure serialized whole-file shard bounds

Problem (issues539/540): a failed diff command could become empty or partial review input, and numstat omitted headers/context/framing from the4000-line challenger budget. A clean verdict on missing input and an estimated shard admission are not evidence of complete coverage.

Decision: challenge/defend capture command stdout/stderr through pipes and refuse failures before the provider with a closed sanitized diagnostic. Only exit1 with nonblank stdout and no stderr, operational error or signal retains the git diff --exit-code convention. Exit0 with an empty diff remains valid; a policy.lines>0 restriction is outside this scope. Rebuttal adds no diff acquisition.

Git/SVN policy collection and CLI rendering share the same inventory, scope and serializers. Per-file split(newline).length measurements include headers, context, untracked framing and final empty line. Summing standalone counts is a conservative upper bound for a joined shard, not an exact concatenated count; added/deleted remain statistics. Keep files whole, cap6 and actual4000 guard, explicit overflow and original coverage indices. No margin heuristic or larger budget is introduced.

External challengers require a complete measured bound; legacy estimated rows require recollection. Failed/unavailable measurement blocks every engine and remains incomplete coverage. Native keeps its existing valid oversized allowance and legacy rows without the new field; this does not alter Native effort/model binding, routing, timeouts or provider recovery.

Verification is pending at preparation: four existing scoped suites, independent final code/data review and the hosted delivery gates. Fixtures cover command failure/signal/partial output and sanitized no-provider refusal, Git/SVN serialized parity, the numstat3872 case, measured packing and legacy Native/external coverage rules. No new provider run, broad local suite, hosted approval, installation or human acceptance is claimed.


### 2026-11-30 — Bounded Windows lease publication contention (#543)

Problem: a transient rename refusal escaped heartbeat as an exception and could leave its temporary file. The reported competing reader is not a proven cause. Decision: retry only Windows EPERM/EACCES/EBUSY three times under the same mutex and temporary, sleeping50+100ms and rechecking live ownership before every rename. Exhaustion has a private sentinel mapped to `lease-publish-contended` only after mutex release; acquisition and protected-window publication also refuse without claiming success. Best-effort cleanup targets only this publication's temporary. Other IO failures, guard loss and failpoints (including after successful rename) keep their exception semantics; TTL, generation, recovery and protected read-only heartbeat stay unchanged. Evidence: official071ef source inspection; scoped lease regression and independent review pending. Persistent IO can also refuse cleanup; this is not a guarantee that every orphan disappears or a diagnosis of the Windows lock holder.


### 2026-12-01 — Native bootstrap diagnostics and reviewed prepare compatibility (#545, #546)

SessionStart exposes a fixed, sanitized bootstrap refusal together with any schema warning in one JSON response; success stays quiet. The explicit merge-settings --hooks-only mode repairs only recognized Forge registrations after strict bounded parsing, identity/hash comparison, private backup and atomic publication, preserving permissions, statusLine, MCP and unknown custom hooks. --check-hooks and forge-doctor --check native-hooks inspect a settings file only and never authenticate the live host or effective merged configuration. Missing carrier alone does not diagnose a settings defect; normal merge-settings mode remains broader and is not the recommended repair. No automatic settings migration or legacy phase-less hook deletion is introduced.

Without authentic reviewed Claude2.1.333 wrapper/snapshot evidence, this delivery selects the issue's accepted alternative: named unsupported-version refusal at the start of prepare-budget before OwnerContext inspection, and an authoritative recheck of the private original enrollment version in prepare. The real order is BEGIN/claims/lease, then budget, then operational prepare/fork/channel/admission; this is not a pre-BEGIN guard and never clears those records automatically. A matching2.1.322 env hint grants nothing. Exact wrapper/snapshot code pins, process ancestry, authentication and TTL/fences remain. The parser tolerates at most eight repeated literal current private owner/session/SOURCE pairs before the complete canonical Native block; it does not execute, source or rewrite the env file. Unknown/foreign/Native exports, shell commands and incomplete/reordered blocks remain refused. No2.1.333 support is claimed.

Validation: four existing scoped fixture suites and independent code/DATA review pending; no actual operator settings, Native LIVE or provider invocation.


### 2026-12-01 — Refresh measured CI weights without more parallel jobs

Use one canonical build-shard-profile ingestion of60 original worker JSONs from successful run46476811903 attempt1 to replace stale default scheduling weights. Preserve all698 units/platform,20 matrix jobs (5Linux/5macOS/10Windows), three isolated workers/job, prior snapshot, workflows, required checks and verified postmerge reuse. The versioned snapshot separates archived run/head/event identity from current generation code/time; it contains only normalized timing IDs and sanitized provenance. The same-observation replay models shorter tails (roughly36.72/34.44/28.52min max workers), not a future runtime guarantee or timeout gate. No4-worker expansion, test rewriting or new infrastructure. Scoped shard/profile/parallel verification and independent review remain required; real full-PR CI will supply the future walltime/start-wait evidence.


### 2026-12-01 — Reviewed Claude 2.1.333 prepare profile (#546, #547)

The reviewed version table now maps 2.1.322 and 2.1.333 each to exactly one wrapper/snapshot profile; any other version still refuses before OwnerContext inspection, and prepare refuses when the observed three-shell wrapper profile differs from the one reviewed for the enrolled host version. The 2.1.333 wrapper differs only by `\builtin shopt`, a braced `eval`, a single-quoted cwd file and an 8.3 TEMP alias. Its snapshot CODE (lines 1-38) is pinned by digest with a reviewable parameterized preimage in the bridge test; only the two spellings of the host executable vary, both must name the same file, and that file is pinned to the enrolled host binary hash. The two PATH lines stay data (the first may be unquoted with backslash-escaped spaces and parentheses only). TEMP/cwd directories are measured by walking the original components first, so a symlink or junction refuses before resolution; only an 8.3-shaped component may resolve, to an entry of the verified long parent with the same identity, and physical() is unchanged. The legacy owner-only prefix bound is raised from eight to an explicit sixteen because nine were observed on a real host; the literal comparison and the mandatory complete Native block are unchanged.

Validation: scoped fixture regressions (positive CODE333 snapshot on Windows, executable-binding/code/PATH/profile negatives, junction regression, 9/16 accepted and 17 refused legacy prefixes); GitHub CI and independent review pending; no Native LIVE or provider invocation in CI.


### 2026-12-01 — Session pin conflict requires a fresh-session diagnostic (#551)

Only native-host-session-pin-conflict now explains that bootstrap pins disagree and, after an update, directs the operator to a NEW session without --resume or --fork-session. It does not assert the cause, delete or rewrite a carrier, rotate authority or change any source/process/version pin. Hooks/settings repair cannot update the old session pins; all other bootstrap guidance remains unchanged. Validation: existing Hook whole and552 declared selector pending; no operator settings, Native LIVE or provider call.


### 2026-12-01 — Lone never-invoked begin of an ended owner closes expired-safe (#550)

`settleInterruptedOwner` now also admits a lineage with only the original begin (`successors: []`), but only when the live host observes that begin as `not-invoked` with no receipt and no saved response; every other live proof (stopped process, reconciled roots, host attestation, question inventory, witness) is unchanged. Because no worker ran, its administrative terminal is `expired-safe` (`cancelled`, `owner-stopped-uninvoked-begin`, `provider_called:false`) without `terminal_failure`, so the unit returns to ordinary selection and the new owner takes a normal begin of the same unit; the native bridge still refuses linked entries, so the failure + linked-reentry path would not unblock a native task. Invoked or unknown originals keep the #375 contract (successor required, failed terminal, linked reentry). The same operation now admits, and archives with exact bytes under the filelock guards, only the expired v2 byte-level locks of that run AND that previous (attested-stopped) session: a run holding a claim is never reaped, so those locks would otherwise stay live forever and block the interruption; any other lock still refuses with `owner-resume-file-lock-present` and zero effect. A saved loop snapshot still holding the `dispatch_required` decision of that begin is no longer stuck on `unit-identity-mismatch`: `validatePending` recognizes the witnessed expired-safe closure of that exact begin (`pending-begin-released`), and only that verdict lets `next` drop the stale decision and ask the controller for a fresh selection. That fresh begin never replays the released begin's derived key: the orchestrator uses the deterministic successor key `<key>:released-<16 hex of the released begin checksum>`.

Validation: scoped controller regression (positive settle, released old-generation lease, idempotent replay, normal re-begin of the same unit with new owner/generation; zero-effect negatives for invoked/unknown/saved-response/active-process/JSON attestation, foreign-session lock and unexpired lock; expired own-session lock archived byte-exact; loop drops only an administratively released decision, other refusals still block; orchestrate end-to-end: settle then next opens the successor-key begin with new owner/generation, idempotent on retry); GitHub CI pending.


### 2026-12-01 — Bind administrative lock archival and released decisions (#550, #552)

The public read-only lock inventory is evidence only. Archival requires the original live in-process interruption capability, a unit in its validated basis, and the exact previous run/session plus current actor; these are checked before mutation and under the actual lock guard. IDs, SHA, expiry or JSON copies cannot grant that authority. Released-begin replay first validates begin checksum, unit, milestone and host; only the exact released decision exempts the old owner token and re-enters ordinary selection. Existing stopped-owner proof, byte-preserving evidence, process/authentication and lease fences remain. Validation: bounded existing controller/orchestrate regressions and independent review pending; no Native LIVE, provider or consumer recovery.

### 2026-12-01 — Claude Code 2.1.333 live hook payloads and the sealed Agent mode (#554)

Problem: on Claude Code 2.1.333 a prepared native execute-task never reached the Agent. The first parent PostToolUse carried a new common field `scratchpad_dir`, which the closed live schema refused (`native-host-live-schema-unknown`); the same event reported the owner session's own `effort.level` (medium) while `liveCommon` required the worker route effort (high) on every event; and the bridge sealed `run_in_background:false`, a parameter the 2.1.333 Agent schema does not expose, so the original host could never reproduce the sealed wire digest (`native-host-agent-input-arguments`).

Decision: `scratchpad_dir` joins the common live fields as bounded text. Parent-session events (no `agent_id`) pin the owner effort on first observation and must keep it; child events with `agent_id` must equal the route effort. The original hook reads only literal `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`, binds that closed fact into the authenticated MAC envelope, and the receiver verifies sender/source/session before a private observation witness carries it. PreToolUse(Agent) requires that proved fact before execution admission; prepare/Bash/snapshot data or public JSON cannot grant it. The sealed Agent input excludes unsupported `run_in_background`; omission and `background:false` are not mode proof, while raw/effective digests and all return/join guards remain exact.

Validation: focused profile regression with a 2.1.333-shaped payload (positive; unknown key, non-text `scratchpad_dir`, extra effort key, drifting owner effort and foreign worker effort refused), bridge wire regression (a string `"false"` mode and a legacy boolean seal refused; genuine prepare seals no mode). GitHub CI and independent review pending; no Native LIVE or provider invocation in CI.

Evidence and limits: reviewed Claude Code2.1.333 vendor code re-reads the flag getter and invokes background policy per Agent launch; parsing cache refreshes on string change. This supports the original-hook admission check, not a claim against a malicious operator changing flags between check and action. No settings are written; an unproved default-background host refuses. Official behavior: https://code.claude.com/docs/en/sub-agents#run-subagents-in-foreground-or-background and https://code.claude.com/docs/en/hooks#common-input-fields . Scoped DATA/fixture checks and independent review pending; no Native LIVE/provider acceptance.

## 2026-12-01 — Recover only measured orphan Native coordination

Problem: the owner recovery reader rejected native-host-profile-v1 before it could diagnose an orphan window. Its generic execution measurement is deliberately sidecar-only and uses a different request identity. A separate reported argument refusal must not justify weakening Native integrity failure handling.

Decision: add a closed Native execution measurement using the full original request digest and exact relay/attempt/pointer/seal, PID/start, claim/BEGIN/lease, physical roots/index and retained channels. Release the external coordination fence only after genuine live host, relay-owner and exhaustive writer joins, followed by reconciliation and repeated fenced CAS. Retain every run, unit lease, claim and result channel; incomplete legacy evidence remains a named refusal. Preserve generic sidecar recovery and its Native-substitution negative.

Validation: the existing original clientAgentInput/relay frame proves malformed wire is rejected before net.connect, while the exact unchanged wire reaches the connect boundary. That does not prove the entire historical4.52.35 incident chain or server admission, and does not authorize changing server/profile fatality. Existing execution recovery fixtures exercise actual local process closes and DATA Native window measurement; formal final results and delivery/CI remain separate evidence. No provider, Native LIVE session or consumer settings are involved.

## 2026-12-01 — Native begin_key admits the #550 successor chain (#560)

Problem: since #550 the controller derives a successor begin key per administratively released begin by appending `:released-<16 hex>` (at most 32 hops). The native host request bounded every input id, `begin_key` included, to 128 characters, so a milestone-scoped key was refused with `native-host-owner-input-id` from the third hop on, while the controller still selected it.

Decision: only `begin_key` strips trailing `:released-[a-f0-9]{16}` segments (at most 32) and then requires the unchanged ordinary id grammar on the remaining base. Every other id keeps the plain 128-character bound. Existing begin records keep their keys; nothing is renamed or compressed, so committed successor begins stay idempotent.

Validation: focused request regression (0, 1, 2, 3 and 32 hops admitted, including a maximal 128-character base; 33 hops, foreign or uppercase suffixes and over-long bases refused; run/milestone/dispatch ids still refuse the long form). GitHub CI pending; no Native LIVE or provider invocation.

## 2026-12-01 — Future Native windows: authenticated conservative Windows boot recovery (#562)

Decision: replace plain-JSON/dead-PID/polling release with an ORIGINAL anchor enrolled only through genuine Native LIVE admission. Bind complete request, host/relay PID/start, generation/token, machine/SID and physical roots; authenticate it using a private external HMAC key with OS ACL/DPAPI checks. A later recovery requires real stable BootId strictly greater and GetTickCount64 strictly regressed by more than two seconds on the same machine. No undocumented boot-GUID ABI, auto reboot, provider call or new background framework is introduced.

This deliberately refuses ambiguous/late verification even after an actual restart: a window opened 10 seconds after boot may not recover when new-boot verification occurs after 10 seconds. Legacy missing anchor or complete original request refuses by name. Doctor --owner-window --apply is the production external-terminal entry; the foreign-session hook remains deny and gives that command. The retained Native manifest can supply its exact complete request after digest validation; IDs or reconstructed JSON cannot substitute it.

The opaque witness is revalidated and consumed under the existing reconciliation guard/CAS, releasing only external coordination. historical_join stays not-observed; run, BEGIN, unit lease, claim, receipts/channels and acceptance/publication gates remain unchanged. Sidecar and genuine-join paths are preserved. Project copies, same boot, tampering, foreign roots and JSON capabilities refuse; arbitrary same-SID key access/admin/full-machine clones are outside the existing threat boundary.

Validation: three existing scoped checks passed (private DATA original boot/doctor frame, Doctor whole and HookStop whole), plus one real READONLY OS observe smoke. No real reboot, between-boot recovery, key enrollment/ACL mutation, Native LIVE, provider or consumer session was tested. Independent core security review passed; final provenance/union/CI remain separate. Technical evidence: issue562-boot-producer-research-20261201-r1 REPORT f534a22b18f076894838c0eba88b72fbaa2c3c58f84700589f97c37b7a458a82 and BOOT-GUID-ADDENDUM; security checklist 2cacdc6a…187cbdd and final functional review116ee313…de91a0e. Microsoft BootId and GetTickCount64 references and the availability limitation are documented in shared/forge-owner-recovery.md.


## 2026-12-01 — Exact filesystem identity at the release root

Problem: Number-valued stat dev/ino can merge distinct identities above2^53. Decision: only the release resolver sameDirectory reads both stats with bigint:true; physical directory equality, alias support and ancestor-repository refusal remain unchanged. The deterministic existing nested-archive case supplies adjacent64-bit inodes that alias as Number, restores its scoped fs wrapper in finally and preserves the same-identity path positive.

Evidence: independent static precision proof; targeted RED/GREEN and existing version suite pending. The observed PR563 Windows CI failure did not record filesystem identities, so its cause remains UNKNOWN. No boot-recovery policy, release gate, timeout or broad filesystem refactor is changed.


## 2026-12-02 — Exact private-leaf creation identity (#564)

Decision: restrict the same precision repair to six identity reads inside writeFreshLiveFile. BigInt dev/ino, nlink1n and BigInt byte-length comparisons preserve the existing physical path, ACL, exclusive-create and byte-readback guards. The existing real parent rename/mkdir regression uses adjacent64-bit inode identities that collide as Number; refusal must occur before any open. Four existing private-role positives retain exact payload/ACL and no-repair checks.

Validation: bounded original-case RED/GREEN and four-role positive verification pending; no whole Bridge, real OS ACL, boot or version rerun. Static Number identity aliasing is confirmed independently; the previous Windows CI parent-drift occurrence did not retain filesystem identities and its cause remains UNKNOWN.


## 2026-12-02 — Bound delivery metadata separately from declared evidence (#565)

Problem: canonical root capture publishes the entire dirty workspace, while historicalCapture rejected more than256 metadata rows before projecting a small declared source scope. Decision: keep the existing1MiB stable JSON bound, permit at most65536 raw metadata rows and explicitly retain the256 resolved-source evidence cap. Every metadata path and duplicate is still checked; dirty-hash precedence, complete envelope digest, root/time/plan checks and strict current-file validation stay intact. Publisher schema, Git inventory binding, VCS and glob semantics are unchanged.

Old full envelopes and replay are consumed without resealing or rewriting. Tests use bounded private fixtures with760 metadata rows and five declared sources, canonical delivery/controller completion and negative limits/provenance cases; actual consumer SVN, live Native/provider and unit completion are not exercised. Source implementation and scoped checks pending final review; final canonical provenance awaits the actual installed563 release.


## 2026-12-02 — Explicit global update scope and complete projection plans (#566)

Decision: add opt-in --global-only through update, remote bootstrap and installer. Unsupported remote source help refuses by a named scope diagnostic before fallback execution. Both renderers omit semantic project targets before writing or loading project procedures; installer skips only project preflight, backup and standing sync, retaining source procedure validation, global capability/core gates and existing project_root/project_files/ownership per adapter. No existing binding means a named refusal; cwd is not a new project binding. Global-only also avoids consumer-context cache resolution.

The ordinary mode remains the default and exposes sanitized renderer write/preserve/skip/conflict operations in the same preview/apply plan and a projections field, retaining earlier projection writes even when subsequent sync skips. Contents are never returned. Verification uses only explicit temporary core/homes/projects with write fences established before imports; no actual project/global/panel apply, Native LIVE or provider test. Source implementation and isolated checks pending final review; qualified40 clock/project preservation remains separately reported, not relabeled stockPASS.

## 2026-12-02 — Reviewed Claude 2.1.334 prepare profile

Problem: after Claude Code updated to 2.1.334, `prepare-budget` refused with `native-host-prepare-version-unsupported` before any owner context; native execute-task dispatch could not start on the consumer host.

Decision: add 2.1.334 to the reviewed version table with its own profile. Measured on the Windows Git-Bash host, the Bash tool wrapper is byte-identical in shape to 2.1.333 (`\builtin shopt`, braced `eval`, quoted cwd file), so a new `REVIEWED_PREPARE_WRAPPERS` table maps each reviewed profile to the wrapper shape it observes (2.1.334 → the 2.1.333 wrapper). The snapshot CODE is then checked under the version's own profile. The 2.1.334 snapshot keeps the 41-line shape and executable bindings; only line 6 quotes the `hash`/`typeset` builtins, so its parameterized CODE gets its own pinned digest (`3dfdcf92…`, identical across two independent session snapshots). CODE333 is refused under 2.1.334 and vice versa; any other version still refuses before OwnerContext.

Validation: focused fixture regressions (CODE334 preimage digest, only-line-6 delta, cross-profile refusals, wrapper table, version table) and the two live 2.1.334 snapshots of the consumer host accepted under the new profile; GitHub CI pending; no Native LIVE or provider invocation in CI.

## 2026-12-02 — Boot enrollment admitted before the owner window lock exists

Problem: since #562, `open()` acquired the `owner-transport-window` lock and only then called `sealEnrollment`, which runs `assertActivityAdmission`. The real profile read prelude re-enters `withMutation`, and `recon.lock.assertGuard` calls `assertMutationAllowed` → `observed()`. That observed the lock directory without its `binding.json` and threw `owner-window-unmeasured`, so every live Claude native execute-task `prepare` failed before any Agent (seen on a consumer host: frames `forge-native-host-request.js:262` ← `forge-native-host-profile.js:179`). The private boot DATA test missed it because its profile facade returned without re-entering the guard.

Decision: split the enrollment. `admitEnrollment` (profile admission, live relay binding checks, process/boot facts) runs inside the same owner mutation guard but before the window lock is acquired and returns a one-shot admission capability bound to the binding digest. `sealEnrollment` now takes that admission, requires the same owner and binding digest, the identical still-held canonical mutation guard and an actual locally acquired owner-window lock, and only then builds the MAC-signed anchor from canonical lock metadata. Every consume attempt invalidates admission. Capability validation checks current profile revocation/source/actor without re-entering the activity read prelude. Copied lock metadata cannot supply that authority. The anchor payload, its fields and the window binding are unchanged; an enrollment can no longer be sealed without its admission.

Validation: the boot DATA facade now re-enters `withMutation` like the real prelude; RED without the fix (`owner-window-unmeasured`), GREEN with it; added refusals of unadmitted, outside-guard, released/reacquired/revoked/foreign guard, owner/request mismatch, admission copy/replay, metadata-only/copied/released lock and revoked profile, all before key access. The genuine same-guard and real-lock positive and existing lock suite pass. GitHub CI pending; no Native LIVE or provider invocation in CI.

## 2026-12-02 — Preserve binary delivery evidence and physical review scopes (#570, #571)

Problem: delivery completion decoded every declared source as UTF-8 even when only its stable byte hash was needed; mixed-root slice review refused on a valid foreign single-root task before collecting the chosen root.

Decision: read declared code/artifact sources as opaque bytes while retaining strict UTF-8/JSON validation for structured evidence. Preserve byte-only mode through cache hits and rereads; strengthening a cached byte read to text or JSON still validates encoding. Existing path, stable-read, size, cache-budget, current-source and hash guards remain intact.

Review scope validates every qualified task path before selecting paths for the requested physical root. A foreign valid task contributes no paths to that root; invalid foreign paths/contracts still refuse. If no qualified contract names the requested root, refuse instead of degrading to the entire working-copy diff. Legacy unqualified manifests and exclusion reporting retain their behavior.

Verification: scoped clock cases cover binary completion/current-source drift, strict cache upgrades and byte limits; review regressions cover both physical roots, foreign invalid paths, unrelated cwd and excluded files. Tests and independent final review are recorded separately from CI, merge, release and installation. No Native LIVE, provider or consumer mutation is part of this repair.

## 2026-12-02 — Owner amendment of an admitted task's writes (`amend-writes`)

Problem: an `execute-task` that returned `partial` because its plan forgot product files in `writes:` could not be re-executed. The worker correctly refused to write outside its claim, but the owner had no supported path: editing `writes:` in the T-plan made the resume begin refuse `plan-generation-drift`, and the owner mutation chain (`add-task`, `add-slice`, `decompose`) had no operation to amend a known task.

Decision: add the owner mutation `amend-writes` to `forge-plan-validation.js` (`begin-mutation --operation amend-writes --task <T> ... --owner <owner>`, then the owner edits only `writes:`, then `finish-mutation --ref`). It applies only to an enrolled, completed plan-slice generation and only to listed tasks that are neither checked in the S-plan nor carry a committed successful `execute-task` completion of the slice (`plan-mutation-task-completed`, `plan-mutation-task-unknown`). The intent keeps the admitted declarations of the amended tasks (`amended_declarations`, verified against the before inventory); the admission re-admits the whole slice strictly with the same membership and order and a valid graph, keeps every other task's exact declarations and each amended task's `depends` and roots, and requires its `writes` to change. The chain verifier recomputes all of it, so the admitted semantic digest moves forward deterministically and an unadmitted edit is still drift; an open intent still blocks with `plan-mutation-pending`. Claims are unchanged: the next dispatch re-derives the claim from the amended plan writes (`--source plan-writes`); a worker's `files_changed` still never expands a claim.

Verification: focused `forge-plan-creators.test.js` cases cover drift before the amendment, the open intent, admission, `check` current, a fresh-process execute begin of the paused task, refusals for unchanged writes, `depends` changes, other tasks' declarations, protected and traversal paths, membership changes, checked or controller-completed tasks, unlisted tasks, unenrolled slices and a forged intent. GitHub CI pending.

## 2026-12-03 — Bind completed tasks to their begin slice and align current-source bounds (#573, #575)

Problem: a successful controller completion may advance `active_slice`, so its resulting state cannot identify the slice whose task completed. Separately, ordinary task delivery still imposed the 2 MiB structured-evidence bound on declared raw sources that capture and endpoint delivery accepted up to 8 MiB.

Decision: attribute completion through its unique committed begin with matching milestone, unit, owner digest, host and lease generation. Missing or ambiguous lineage and an invalid begin slice refuse amendment; a homonymous task begun in another valid slice remains independent. Both ordinary task and endpoint current-source validation use the same 8 MiB raw-source bound. Structured owner evidence remains limited to 2 MiB; cache and entry quotas, stable reads, byte hashes and drift rejection remain unchanged.

Verification: directed clock cases cover 3 MiB delivery, ordinary/endpoint admission above 2 MiB, drift and the 8 MiB boundary, cache accounting and strict text upgrades. The plan regression exercises completion retaining or advancing its slice and a homonymous task in another slice. These local checks do not prove real consumer resume, CI, merge, release or installation.

## 2026-12-03 — Require usable decomposition pause before new admission (#577)

Problem: the mutation helper admitted a never-started parent decomposition, but aggregate verification later required the genuine pause/child-entry chain. Disposable fixtures on 4.52.43 confirmed two historically proven child deliveries could still leave the parent without a verification binding; the documented R9 pause/continue path supplied that binding.

Decision: refuse fresh decomposition preparation and still-pending finish unless one unconsumed committed decomposition pause matches the parent, slice, canonical BEGIN/checksum, before-plan hash and workflow reservation. Authenticate journal event order to reject a pause superseded by a later scoped parent attempt, without sorting lease IDs or trusting timestamps. Keep the controller and aggregate verification unchanged. Existing open intents remain inspectable; committed historical admission replay does not require new pause authority. Unsupported previously admitted consumer states receive no fabricated recovery history.

Verification: focused creator cases exercise missing/generic/wrong-parent or invalid pause proof, ambiguity, a later parent attempt, legacy pending finish and admitted replay. The original R9 auto/task and receipt-only interoperability cases remain exercised on the changed runtime. Malformed journals may be refused earlier by the existing owner boundary; that stronger refusal is preserved. Fixtures use local verification/delivery APIs and explicit synthetic receipts where the original R9 fixture requires them; they do not prove real consumer, Native or provider execution. Independent review, CI, merge, release and installation remain separate evidence.

## 2026-12-03 — Measure SVN sidecar coordination before releasing an orphan window (#579)

An interrupted milestone sidecar can retain a `started` receipt and its owner window. The strict SVN inventory can block inspection of that window. The resumed conversation can also retain the same identity across process lifetimes.

Use one strict whole-root SVN snapshot for sidecar coordination. Its digest includes modes, properties, links and file contents. Surface bounded diagnostics if inventory or its deadline prevents reconciliation. Bind any explicit recovery snapshot limits to the observation and remeasure under the existing fence. For the same conversation, require a live termination observation of the original coordinator bound to its PID and lock generation, plus the complete writer census and exact reconciliation. Release only the coordination window, preserving request channels, the receipt, run, claim and lease.

The local regression uses a real oversized SVN working copy and a real child exit. It exercises the blocked and fully measured paths, a false lock generation, content drift and metadata preservation. The historical consumer report provides no authenticated prior-process termination for an application of this recovery.

## 2026-12-03 — Archive authenticated orphaned Sidecar windows after a Windows reboot (#579)

A local reboot can end the original Sidecar coordinator without retaining its terminal tool event. The ordinary owner recovery contract requires observed historical termination and cannot use a reboot timestamp as the original join.

For an explicitly enrolled Codex Windows Sidecar execution, seal the exact request, binding and coordinator identity before launch with the OS-protected boot key. Administrative retirement requires an authenticated later boot of the same machine and physical roots, an exact live decision, current writer quiescence and a complete remeasurement under the owner fence. Archive the original lock with its durable intent. Resolve pending readback only after fresh validation of the same evidence. A retired dispatch cannot write or publish, and the original `started` receipt, reservation, lease, claim and files stay intact. Ordinary controller admission remains responsible for any new attempt.

The isolated SVN fixture uses the real origin signature and archive transitions with a controlled Windows observation and private key. It checks absence and tampering of the anchor, same boot and reused PID, current writer coverage, retained output, root and reservation drift, interrupted archive readback, and controller admission without dispatch. The reported historical window has no pre-boot anchor. Its reboot and retained timestamps leave the original coordinate binding unproved.

## 2026-12-04 — Require execution declarations at new plan admission (#581)

A verification-only plan with empty `writes` and `expected_output` could be admitted and would then refuse execution. Apply the executor's nonempty declaration requirements at fresh plan admission. Keep the structural and historical checks for existing generations and replays. Use host checks or the verification of a task with real deliverables for work that produces no file.

The local baseline fixture admitted the plan and reproduced both executor refusals. Regression cases check fresh admission, valid declarations, historical structure and the direct plan creators.

## 2026-12-04 — Reopen paused dispatches through the controller (#582)

An operator continuation could be persisted as a successful result for a unit that had only reached its dispatch boundary. The milestone selector could then stop while the completer's artifacts were absent.

Resolve the pause against the committed BEGIN, lease generation, result and published order. A dispatch continuation requires an explicit execution intent. The controller opens the same unit on a fresh lease and preserves its workflow step. For a newly resumed ordinary artifact unit, the Native or Sidecar publisher binds its attempt and successful publication to that BEGIN and lease. Completion verifies the bound publication and rereads the required owner artifacts. The execution and partial continuation paths continue to use their delivery and live inspection checks. Genuine questions retain the answer path.

The isolated milestone fixtures cover refused text with unchanged event bytes, a new lease for the same step, stable replay, stale publication refusal, and CLI completion with evidence from the matching publisher. The local Native fixture uses the supervised invocation boundary. The Sidecar fixture uses canonical artifact publication and readback.

## 2026-12-04 — Scope long SVN snapshots to an explicit Sidecar recovery (#579)

A real working copy passed the explicit byte limit and exceeded the fixed 60-second whole-root deadline during content hashing. The refused snapshot had no complete digest.

Accept a bounded `timeoutMs` in the Sidecar recovery snapshot limits and carry it through inspection and fenced remeasurement. The default whole-root and individual command budgets still apply when the corresponding deadline is not overridden. Require complete root coverage and the original writer and origin checks before either recovery or administrative retirement.

The owner fixtures compare different time budgets and preserve original metadata when bound evidence changes. The VCS fixture exercises the distinction between the ordinary and extended deadlines with an injected clock and real SVN commands.

## 2026-12-04 — Budget full SVN snapshots for larger working copies (#593)

The reporting working copy contained about 15 GB of data, much of it ignored build cache. The ordinary 8 GiB total budget refused it before dispatch. The before/after checks use content hashes to establish whether writes stayed within the claim, including when an ignored path is explicitly claimed.

Use the root's resolved `svn_snapshot` preferences to set time and byte budgets for an ordinary whole-tree SVN snapshot. The default remains 60 seconds, 512 MiB per file and 8 GiB total. The configured ceiling is 600 seconds and 64 GiB for each byte limit. Every measured file, including ignored files, keeps its content hash.

The comparison reuses the snapshot's byte limits and recorded extended deadline unless given an explicit deadline. The profile for scoped review-fix and the fenced owner coordination API retain their own limits. A larger budget can increase the time spent at each checkpoint, and an over-budget tree still refuses the snapshot. The altered path has been tested with an isolated SVN fixture and controlled time, with no measurement of the reporting working copy.

## 2026-12-04 — Render SVN primary roots as shared in the native host bridge

The Claude native host bridge refused every task whose primary code root was SVN (`native-host-render-isolation-unsupported`), because it always rendered worktree isolation with the observed git branch. SVN has no branch or worktree isolation, and forge-isolation already runs SVN roots shared. The only remaining route for those projects was the CLI sidecar, which requires a separately registered account.

For an SVN primary root, render `shared` isolation with CODE_DIR equal to the primary checkout and no branch. This matches the sidecar prompt for the same unit. Git roots keep worktree isolation with the observed branch. Other VCS values and a missing primary root still refuse. The snapshot, delivery and read-only guard paths already handle SVN.

## 2026-12-04 — Bind the strict SVN census outside the Native manifest

A real SVN working copy produced a strict census of 183,497 hashed entries, about 61 MiB of JSON. The Native delivery manifest embedded it, and the owner bridge refused the write with `native-host-spool-bound` against the 8 MiB manifest bound. The refusal named neither the role nor the size.

Keep the manifest bounded. `prepared.snapshots[].svn_state` becomes `svn_state_ref: {sha256, bytes}`, which binds the exact census bytes. The bytes live in the immutable, content-addressed sibling `<resultFile>.svn-state.<sha256>.json`. The owner writes and verifies them before publishing the manifest. The bridge admits only the exact Native result sibling under the dedicated `native-snapshot` role, with the same check on an identical write. The 256 MiB per-file bound and separate 512 MiB aggregate apply to the distinct censuses proposed before writing and to the bridge spool. The attempt verifies the protected path, size and digest at start, resume and publication. It refuses `native-svn-state-missing`, `native-svn-state-changed` or `native-svn-state-ref-invalid` when that evidence fails. Manifests with an embedded census remain readable through `readSnapshotSvnState`. Spool size refusals carry the role, byte count and bound.

The orphan and post-reboot readers use the same bounded digest measurement for the Native census files. A complete census can be measured before the manifest exists. The observation covers only custody of the bytes and preserves the surrounding recovery controls. Reset uses its own repository state. The fixtures cover a census above the 8 MiB manifest limit, rereading at resume and replay, a missing or changed census, legacy embedded reads, and recovery with a census above the 16 MiB ordinary spool limit.

## 2026-12-05 — Seal the Agent foreground argument instead of requiring the environment proof (#603)

The Native bridge admitted the worker `Agent` only when the Claude Code process had `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`, because Claude Code 2.1.333 exposed no `run_in_background` parameter to seal. The requirement was undocumented and was checked only after the owner window was held, so a session opened without it locked up and needed a reboot to recover.

Measurements on Claude Code 2.1.337 in isolated headless sessions recorded every hook. With the parameter omitted, the Agent launched in the background: `PostToolUse` returned at once with `status: "async_launched"`, and `SubagentStop` arrived later. With an explicit `run_in_background: false`, both in the model call and when injected by a PreToolUse `updatedInput`, the Agent stayed in the foreground: `PostToolUse` returned `completed` only after `SubagentStop` and the last write, including for a worker that ran for more than 150 seconds. With the environment variable set, an injected `run_in_background` was dropped from the effective input. Two parallel subagents were bound without ambiguity by `tool_use_id` and `agentId`. A session killed mid-run delivered no `SubagentStop`, and a descendant process of the worker still wrote a file afterwards, whatever the foreground mode.

The profile now chooses the foreground proof when it builds the intent. When the environment variable is set, or the host is older than 2.1.337, it keeps the environment proof unchanged. Otherwise it seals `run_in_background: false` with the Agent arguments. The existing argument digests then require the explicit false at PreToolUse and in the PostToolUse input. The two proofs are exclusive: a sealed false observed with background tasks disabled is refused at PreToolUse with `native-host-foreground-mode-conflict`, before the worker starts. A return with `status: "async_launched"` is refused with `native-host-live-agent-backgrounded`, and the worker is never joined. The existing ledger still requires `SubagentStart`, every worker Read/Write, `SubagentStop` and a `completed` return. Recovery after a killed session is unchanged.

Profile DATA cases cover proof selection by version and environment, admission with the sealed false, the conflict, other parameter values, a completed return carrying the sealed false, a return without it, and the background transition in both modes.

**Correction, same day: the sealed proof is headless-only.** The 2.1.337 measurements above ran in `claude -p` sessions (`CLAUDE_CODE_ENTRYPOINT=sdk-cli`), whose Agent schema exposes `run_in_background`. An interactive session (`cli`) on the same 2.1.337 does not: its Agent schema has no such property. The first live dispatch from an interactive session sealed `run_in_background: false`, the model emitted it as the string `"false"`, and the original PreToolUse hook refused the call with `native-host-agent-input-arguments` after the owner window was held, locking the session as before. The profile now chooses `sealed-argument` only for the measured headless entrypoint `sdk-cli` on 2.1.337 or later. With the environment variable set it keeps the environment proof. In every other case it refuses the intent with `native-host-foreground-unavailable` while the invocation is built, before any Agent call. Unmeasured entrypoints (VS Code, SDKs, desktop) fail closed. Interactive sessions still need `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`.

## 2026-12-04 — Release the Native owner window after an unsealed failure

A Native owner failed before sealing any Agent invocation: its delivery manifest was refused (#598). The owner process kept its window. The next host hook, the `PostToolUse` of the prepare command itself, reached `retainLiveObservation`, which read `row.sealed.invocation_sha256` without a seal. The resulting `TypeError` became the live fatal error. From then on every hook of that Claude session was refused, and only an external `forge-doctor` run could recover it.

The same owner process can release its window after the original delivery attempt refuses an oversized `native-manifest` before sealing the Agent. The bridge binds that refusal to the actual request, owner window and complete spool inventory. Closure revalidates the active scope, BEGIN, claim, lease, protected roots, captured input hashes and unchanged spool bytes under the owner guard. It requires an unused file-lock ledger and absence of a receipt, callback, result and publication. The profile is then fenced against any later seal. The attestation records `native-manifest-size-refused:pre-seal:<window-sha256>`. Once both the coordination window and protected lease window close, the same owner stops its relay and exits. The refusal then reports `provider_called: false` and `owner_window.possible_native_writers: 0`. The unit lease and its generation are preserved.

Unproved and post-seal failures retain their existing coordination. An observation that reaches the unsealed relay is refused with `native-host-live-unsealed-window`. With no retained window, ordinary host hooks follow their empty pass-through path. The isolated regression exercises the production owner process and window controls with a smaller fixture-only manifest bound. The separate spool regression checks the published 8 MiB bound.

## 2026-12-05 — Recover a retained sidecar response whose receipt binds the raw request (#610)

A milestone `execute-task` sidecar request was built by hand without `scope` and `phase`. `runUnitSidecar` accepted it. Because `withExecutionActivity` opens the protected owner window only for `scope === 'milestone'`, the attempt ran without that window. The owner's own `PostToolUse` hook then rewrote the run heartbeat (`runs/<run>.json` and `auto-mode.json`) while the worker ran. The adapter failed `execution-protected-metadata` (terminal, `recovery: operator-required`), after the provider had returned `done`, and the response was retained. The receipt bound the fingerprint of the raw request. Every recovery path (`reconciliationView`, `forge-sidecar-verification-repair`, `validateRecoveryRequest`) recomputes it over `canonicalRequest`, which appends the derived keys. Recovery refused with `owner-reconciliation-parent-invalid`, so the retained output could be neither published nor abandoned.

Measured on a real SVN working copy (Windows, Claude Code 2.1.337 host, Codex sidecar): the raw fingerprint and the canonical one differ only by the trailing `scope`/`phase`. After that refusal was resolved, the next one was `protected-owner-source-invalid`: the attempt's S0 reset-state measured 119,425,491 bytes, above the 16 MB bound of the recovery readers. The writer produces it without a bound.

Decisions:

- **Historical request identity.** `requestMatchingReceipt` uses the exact fingerprint projection, first with the canonical request and then with the strictly ordered trailing derived keys removed. Every removed value must equal the value derived from the remainder by `canonicalRequest`. A validated verification-only successor carries the original fingerprint and request representation for its seal and retained-request checks. It publishes the retained response under the normal checks, without repackaging the original receipt or launching inference.
- **Require scope before transport.** A fresh milestone `execute-task` without milestone scope is refused with `execution-request-scope-required` and `provider_called:false`. The guard also covers the actual transport entry. Canonical recovery keeps the original request for evidence and builds a newly scoped request when a successor needs to execute.
- **Reader bound follows the writer.** `RECOVERY_STATE_MAX_BYTES` (256 MB) replaces 16 MB in the S0 readers of protected-owner-activity and verification-repair. The bound is a sanity limit; the content is still hashed and compared exactly. 256 MB leaves about twice the largest measured state. It does not change the writer, and a state above it still refuses.

- **Silence the hook heartbeat while a unit lease exists.** The same retained attempt passed reconciliation and was refused at publication with `owner-reconciliation-observation-changed`. While the owner was idle, host-internal subagent events caused `bumpHeartbeat` to rewrite `last_heartbeat` in the run record and `auto-mode.json`. The hook now checks leases and updates the two records under the controller's owner boundary. The canonical lease inspection suppresses activity when it finds a lease, debris or an unreadable directory. The heartbeat resumes when the lease directory is empty or absent.

Limits: the fingerprint recognition only covers the three keys `canonicalRequest` appends today. A future derived key needs an explicit entry. The 256 MB reader bound is not a writer limit; a bounded writer is a separate change.

## 2026-12-07 — Bound native SVN delivery sources by the plan (#611)

Two native attempts captured 21,437 dirty SVN paths for a plan with two declared writes. Each source envelope measured about 4.6 MB before formatting and was refused as `artifact-limit`. If either public envelope exceeds 512 KiB, a native task with one SVN root and exact declarations now publishes both envelopes with only the captured rows for writes, outputs, criteria artifacts and link endpoints. Each scoped envelope records the full row count and digest. Every declared path needs a captured SHA-256. The completion reader still matches the declared hashes to the current SVN files, and publication still compares the live inventory with the full capture.

The owner keeps both full envelopes in the immutable, content-addressed verification capture. Its spool budget is 16 MiB per attempt, matching the existing private evidence reader. The bridge binds the verification role to its own file name, checks the content hash on commit and readback, and accounts for those bytes separately from the ordinary spool and the SVN reset census. Small public envelopes retain their original bytes. Glob declarations, other VCS and multiple roots retain the prior behavior.

## 2026-12-08 — Preserve native artifact advisories with reviewed Vitest evidence (#284)

A native execution on Windows/SVN preserved an intentional shared no-op. The verification gate passed, and the substantive heuristic still flagged its empty body. The original result supplied the artifact as a structural criterion, so its publication could not represent the locally observed behavior.

For a retained result, the embedding owner can propose a named Vitest case from an exact command in the original verification seal. The case must have run in the same root. Its pinned test source must contain the case and exercise the imported helper or the exact local fixture constructor. The independent reviewer binds the original capture, criterion, sources, advisory flags and chosen evidence. Replay verifies the same case on the original sealed command and preserves the exact new output line even when its duration differs. The original result, flag, manifest and receipt remain available for audit. A passing suite count, an incomplete line at the display limit or an unrelated case cannot establish an advisory disposition.

The retained manifest reader allows up to 16 MiB and verifies stable file identity and its exact digest. This admits the previously observed 9,673,939-byte manifest while retaining a finite bound.

## 2026-12-08 — Retain Windows Sidecar custody across coordinator exit (#614)

The interrupted Sidecar had a started receipt, an open controller BEGIN and partial SVN writes. After the coordinator exited, a new process could confirm the current process census but had lost the original kernel custody proof and the authenticated history of owner metadata writes.

The opt-in Windows profile starts the signed Codex App Server suspended inside a retained Job Object. A producer commitment binds the BEGIN, claim, receipt and protected writes to the independent keeper before releasing the worker. A later Doctor requires the original keeper, explicit reentry authority, stopped writers and a fresh reconciliation of every claimed root. The controller can then publish an `expired-safe` terminal and return the unit to ordinary selection. The original receipt, claim, reservation and local changes remain available. The historical provider call remains unknown.

The keeper authenticates each publication process by its native identity. It serializes publication epochs and identity-checked moves of the scoped mutexes and lease. Immutable plans are addressed by digest, so a stopped publisher cannot reserve a plan without a native pin. The live Doctor can reconcile a committed owner transfer, verify the registry alias and retire only the exact packages left by an earlier publisher.

The keeper has a three-minute initial enrollment window for the recovery publisher and a one-hour total limit after the tree exits once a publisher authenticates. Shutdowns that also end the keeper use the separate boot-bound administrative procedure. Attempts from before enrollment cannot retroactively obtain this proof.

## 2026-12-09 — Resume a stopped owner with expired file locks (#621)

An active run with a retained claim can keep the expired locks of its stopped owner session. The normal owner transfer now inventories those exact locks under their guards. In the same registry update that transfers ownership, it saves the inventory and the cleanup operation identity. The original locks remain in place until the new ownership record is committed.

The new owner can retry pending cleanup using a fresh run snapshot and observed workspace quiescence. If that owner has also stopped, a subsequent owner can finish the pending cleanup and take ownership after attesting both facts. Each move preserves the exact original bytes in a deterministic archive. A changed lock stops cleanup, and an archived member is recognized on replay. New units wait until cleanup finishes. The tests cover refusal before the registry write, a failure during the second archive, and recovery from another session with one archive already present.

## 2026-12-09 — Publish returned plans on a resumed native slice (#623)

A resumed planner can confirm that the existing plans already satisfy the current inputs. The native invocation now asks for the complete slice and task plan contents and uses the plan artifact receipt to publish them. The receipt binds the returned bytes to the original invocation and the exact controller begin. The owner checks that the planner made no direct changes to the slice, validates its returned plans and publishes the active plan generation, including when the plans are unchanged.

The regression exercises the supervised invocation on both host adapters, a byte-identical result, a changed task plan, a refused direct write, and retained publication replay. An earlier started publisher still requires its own original evidence for recovery.

## 2026-12-09 — Recover an interrupted SVN slice review-fix (#620)

The started receipt binds the original review admission, held claim, and strict SVN snapshot. The coordinator records the launch boundary under the owner fence. When it stopped before launch, the recovery adapter can preserve the original receipt and authorize one reentry through the existing recovery gate. That reentry uses the original destination and review cycle.

On a supported Windows Codex host, `--retain-review-fix-custody` on the unit sidecar request selects the MXC launch profile for this Claude CLI route. The signed worker receives the original model, effort and selected account after the launch environment is checked inside the sandbox. The keeper binds the suspended worker to the original review admission before release and retains the Job Object across coordinator exit. Verification waits for the Job Object to be empty.

Recovery checks the original SVN and owner bytes and the live keeper. With no retained response to replay, it can record that the writer stopped while preserving the original receipt and unknown historical provider contact. After the worker was released, an authorized successor also requires the complete original snapshot over its writable SVN checkout. The successor can use a different eligible native destination under the original review cycle. Prior receipts without those original proofs retain their named refusals.

## 2026-12-11 — Reserve abandonment successors after Sidecar admission (#642)

An admitted Sidecar successor could hit the lease deadline before writing its start receipt. The previously saved reservation then kept the admitted dispatch pending across restarts.

The Sidecar path now persists the reservation inside the admitted owner window before starting the successor. A lease refusal at window entry leaves the admitted dispatch available for a later attempt with fresh authorization, lease and recovery checks. Previously recorded reservations retain their history and still require proof of their own outcome.

The regression uses the real protected window with a controlled clock. Two refused starts leave the original receipt, lease and reservation count intact. With a valid lease, the same admitted dispatch receives one reservation and one Sidecar invocation through the existing transport fixture.

## 2026-12-15 — Hand off application database migrations to the owner

An approved execution plan can require before-and-after evidence around an application database migration. The database that the project script will reach requires independent verification.

The execute prompt directs the worker to record available pre-migration evidence and return blocked with the migration pending for the owner. The operator controls the application database step and its destination. An approved continuation can carry the owner completion evidence into the remaining permitted verification. The template test checks this handoff for read-only, workspace and networked workers with deployment disabled.

## 2026-12-16 — Keep the estimate basis through linked reentry

A milestone estimate can fail at the transport and be reopened by the owner through linked reentry. The reopened unit uses the original estimate basis. The controller checks the current input fingerprints and the linked failure records before admission. The planner receives the same source manifest used to admit the reentry.

A successful linked estimate can produce the time options when its completion belongs to the same lease and owner. The original failure remains in the history. The regression follows two linked attempts and checks that stale inputs and missing reentry authority still block admission. A separate live choice remains necessary before roadmap planning.

## 2026-12-16 - Bind the Windows SVN fixture to its joined coordinator (#659)

The interruption fixture now confirms that the receipt names the exact child joined by the test. For that child only, its post-exit probes use the observed exit. The live and inaccessible coordinator checks still exercise the normal refusal.

On Windows, simulated occupied and inaccessible PID observations reproduced the test failure after the child exited. The recorded runner failures did not identify the original PID observation.

## 2026-12-17 - Preserve original evidence for retained milestone verification

An executed sidecar receipt without a verification capture can use the verification-only successor with the original seal and live owner reconciliation. This keeps the original receipt and executes only the retained checks. A receipt with a passing capture can use the separately verified ready transition.

Native recovery treats aggregate output on either stream as corroboration. A named criterion needs a specific witness. SVN prerequisite repairs compare the complete retained source census after accounting for only the named test edits. A missing premeasured output also requires the original context hash from before launch. Once the original strict census is revalidated, the owner can observe one ignored Webpack cache tied to the artifact package or a sealed check. Only pack files in that directory may vary after the new checkpoint.

The Windows fixtures exercise lease renewal before capture, aggregate-only evidence, properties on an already modified path, and context bytes changed after execution.

## 2026-12-17 - Bind a retained verification to disjoint committed SVN changes

The owner can reconcile a committed SVN BASE change before supplying a declared and premeasured output. The live authority check identifies the complete inventory change. The proof covers regular files outside the claim. Existing files require continuous repository history and matching properties. New files require a new repository addition in an existing parent and empty properties. Each physical file must match its BASE bytes.

Verification reconstructs the original post-join census by restoring just those proven files to their previous rows. The existing protected metadata and early cache checks still apply. The new inventory is fixed at observation, and the successor checks the original result and sealed commands. The original receipt with the earlier failed capture stays available.

## 2026-12-17 - Retain resumed native plan returns through lease renewal (#671)

A resumed native plan can return successfully after the selected lease expires. The publisher first holds the admitted return in a private, size-bounded record linked to the exact started receipt. The native handoff or the owner’s independently observed legacy return must authorize that write. Host invocation and readback guards remain part of admission.

The original lease identity and publisher binding must be current before moving to ready or publishing. A retained ready result is checked against the private return before materialization. A replay of the same bytes can finish without a second callback after the owner renews the original generation. The fixture also refuses unauthenticated retention and a changed ready checksum.

## 2026-12-29 - Reconcile later owner work before pausing a native SVN partial (#686)

A stopped single-root native task can be paused after the owner attests an exact set of newly added or modified ordinary SVN files outside the original write claim. The controller validates the returned receipt against its original census, verifies the current claimed bytes and SVN revision range, remembers the attested delta in the pause and demands the same delta at resume. Unattributed changes, claimed drift and changed baselines remain closed.

An unenrolled slice may amend writes when its owner mutation history already admits an identical, strict graph. The mutation keeps the original slice unenrolled and maintains a checked semantic anchor. A historical slice with no such admission still cannot use this path.


## 2026-12-30 - Reconcile a rejected standalone plan from a nested SVN owner (#689)

Fresh standalone plan preparation validates its implicit checkout before routing. Nested SVN owners supply an explicit checkout contract and keep their own task metadata root.

A historical sidecar plan rejected during publication can release its owner window after independent observation of the original writers and reconciliation of the enclosing SVN checkout and protected owner state. The original request, receipt and saved candidate stay available. A new plan attempt uses a valid checkout contract and goes through the normal planning gate.
