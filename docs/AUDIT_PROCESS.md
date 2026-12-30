# Processo Permanente de Auditoria e Controle de Qualidade — Ricardinho Speak

Este documento define o procedimento obrigatório que deve ser executado **antes de qualquer nova versão (tag `v*` / deploy no Render / envio MSIX na Microsoft Store)**.

---

## 1. Comando Único de Auditoria Automatizada

Execute na raiz do projeto antes de qualquer commit de release:

```powershell
npm.cmd run audit:release
```

*(Em Linux/CI: `npm run audit:release`)*

### O que o comando executa automaticamente (8 portões de qualidade)

| Etapa | Verificação | Bloqueante? |
|---|---|---|
| **1. Análise Estática** | `node --check` em todos os arquivos de `server/`, `public/js/` e `scripts/` | Sim |
| **2. Versão & MSIX** | Confere sincronia de versão (`package.json`, `tauri.conf.json`, `Cargo.toml`, `AppxManifest.xml`, `public/index.html`), `MinVersion="10.0.19041.0"` e existência dos assets obrigatórios da Store | Sim |
| **3. Testes Unitários** | `tests/unit/*.test.js` — força de senha, e-mail, tokens HMAC (adulteração, TTL, invalidação por troca de senha), `RoomManager` (isolamento de cargo voz vs visualizado, AFK, limpeza de live), `PendingRegistrations`, `MediaStore` e integridade DOM HTML↔JS | Sim |
| **4. Testes de Integração** | `tests/integration/*.test.js` — HTTP auth, rate-limit `429`, proteção contra crash `URIError` (`/%c0`, `/api/invites/%FF`), path traversal `403`, `/api/auth/disconnect`, **sessão única** (socket zumbi sem falso conflito, reabertura Desktop com `4000`, corrida simultânea `Promise.all`, takeover encerrando live, limpeza por heartbeat, invalidação por troca/reset de senha) | Sim |
| **5. Testes End-to-End** | `tests/e2e/*.test.js` — fluxo multi-usuário completo: cadastro, servidores, sinalização WebRTC isolada por sala, proteção anti-escalada de cargo entre servidores, exclusão de sala com live ativa e promoção global via `auth-admin` | Sim |
| **6. Testes de Regressão** | `tests/regression/*.test.js` — garante que nenhum bug já corrigido retorne (senhas em texto puro no `localStorage`, guarda estrita de `ws.onclose`, `session-probe`, `/api/auth/disconnect`, endereço oculto, olhinho no admin, encerramento limpo) | Sim |
| **7. Suíte Histórica** | `tests/server.test.js` — bateria histórica completa (12 cenários de ponta a ponta desde a v1.x até v3.2) | Sim |
| **8. Vazamento de Recursos** | Executa ciclo completo `start -> health -> close` em processo isolado confirmando encerramento limpo sem timers/handles pendurados | Sim |

> **Regra de ouro:** Se **qualquer** uma das 8 etapas falhar, a versão está **REPROVADA** e não deve ser enviada para produção nem para a Microsoft Store.

### Comandos individuais por categoria

```powershell
npm.cmd run test:unit
npm.cmd run test:integration
npm.cmd run test:e2e
npm.cmd run test:regression
npm.cmd test
```

---

## 2. Checklist Obrigatório de QA Manual (Hardware / Windows / Store)

Como microfone físico, captura WASAPI/WGC de jogos, WebRTC P2P entre redes reais e empacotamento Windows não podem ser validados integralmente em CI headless, execute este checklist curto antes de publicar um novo `.msix` / `.exe`:

### 2.1. Sessão Única e Ciclo de Vida
- [ ] Abrir o App Desktop (auto-login) -> **não** deve exibir aviso de "conta conectada em outro local".
- [ ] Fechar no `X` e reabrir imediatamente (2 segundos depois) -> conecta direto **sem** falso conflito.
- [ ] Minimizar (`_`) vai para a bandeja oculta mantendo a call ativa; clicar no ícone da bandeja reabre a janela.
- [ ] Com o App Desktop aberto, abrir a mesma conta no Navegador -> bloqueia corretamente e oferece escolha; testar ambas as escolhas (*Continuar no Navegador e fechar o App* e *Manter o App e fechar o Navegador*).
- [ ] Com o Navegador aberto em 2 abas da mesma conta -> bloqueia a 2ª aba; F5 na aba ativa reconecta sem falso bloqueio.
- [ ] Clicar em **Sair da conta (Logout)** -> microfone desliga no indicador do Windows e nova entrada funciona normalmente.

### 2.2. Comunicação por Voz
- [ ] Entrar em uma sala com 2+ participantes em redes diferentes -> áudio bilateral estável e ping P2P exibido no rodapé.
- [ ] Testar Mute Mic, Deafen Áudio, Push-to-Talk em jogo em tela cheia, e troca de microfone/saída durante a call.
- [ ] Simular perda breve de internet (desligar/religar Wi-Fi) -> reconecta automaticamente sem travar áudio ou WebRTC.

### 2.3. Compartilhamento de Tela (Desktop Nativo)
- [ ] Compartilhar **Monitor** e **Janela de jogo** em `720p@30` e trocar ao vivo para `1080p@60` pelo botão **Qualidade**.
- [ ] Confirmar que quem assiste ouve o som do jogo/PC **sem** eco da própria voz da call.
- [ ] Fechar a janela do jogo compartilhado durante a live -> a transmissão encerra automaticamente com notificação.
- [ ] Fechar o App Desktop durante a live -> encerra captura e remove o selo "AO VIVO" imediatamente para todos.

### 2.4. Empacotamento e Distribuição
- [ ] Confirmar que o workflow `CI — Release Audit & Tests` e o `Build Ricardinho Speak Desktop (Windows)` passaram 100% verdes no GitHub Actions.
- [ ] Validar `Ricardinho-Speak-Store.msix` no Partner Center sem erros de `MinVersion` ou assets.

---

## 3. Critérios de Classificação da Release

- **APROVADO:** 8/8 etapas automatizadas aprovadas + checklist manual relevante aprovado, sem erros críticos/altos abertos.
- **APROVADO COM RESSALVAS:** 8/8 etapas automatizadas aprovadas, mas testes manuais de hardware/Windows/PostgreSQL ainda pendentes ou limitações não críticas documentadas.
- **REPROVADO:** qualquer falha nos testes automatizados, erro crítico, falha de segurança ou regressão funcional.
