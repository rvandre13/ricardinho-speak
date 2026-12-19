<p align="center">
  <img src="./public/assets/logo.png" width="96" alt="Ricardinho Speak Logo" />
</p>

<h1 align="center">Ricardinho Speak</h1>
<p align="center">Comunicador de voz <strong>superleve</strong> para jogar com amigos — Web + App Desktop Windows.</p>

<p align="center">
  <a href="https://github.com/rvandre13/ricardinho-speak/releases/latest/download/Ricardinho-Speak-Installer.exe">
    <strong>⬇️ Baixar Instalador para Windows (Ricardinho-Speak-Installer.exe)</strong>
  </a>
  &nbsp;•&nbsp;
  <a href="https://github.com/rvandre13/ricardinho-speak/releases/latest">Ver última versão (Releases)</a>
</p>

---

## Recursos

- **Ultraleve:** apenas 1 dependência no servidor (`ws`) + app desktop Tauri (~6 MB) com instância única (impede abrir duas vezes e reabre a janela já aberta) e ícone na bandeja do Windows (System Tray).
- **Supressão de Ruído, Teclado e Batidas com IA (RNNoise WASM):**
  - Roda **RNNoise** em `AudioWorklet` fora da thread principal.
  - **Filtro Anti-Batida (2× High-Pass 105 Hz, 24 dB/oitava)** + **Gate Neural Anti-Teclado** + **Limitador dinâmico**.
- **Voz em tempo real (WebRTC + Opus):** áudio mono de baixa latência (~40 kbps) direto P2P entre os amigos, com indicador de **ping real da voz P2P** por jogador e **ICE Restart automático**.
- **Sistema de Cadastro e Hierarquia de Cargos (`Admin > Moderador > Usuário`):**
  - **Admin:** controle total — gerencia todas as contas e cargos (promove/rebaixa Moderadores), move qualquer usuário, Server Mute, Kick, Banimento por IP e remove salas.
  - **Moderador:** pode mover, mutar no servidor e kickar **usuários comuns**, além de remover salas temporárias. **Nunca tem poder sobre Admins ou outros Moderadores.**
  - **Usuário comum:** entra nas salas, conversa no chat e ajusta volume individual (0%–200%), mas não pode mover outros usuários.
- **Interação estilo TeamSpeak:**
  - **Arrastar e soltar** usuários com o mouse para mover entre canais (Admin e Moderador).
  - **Botão direito** em qualquer usuário/sala para abrir volume individual, mute local e opções de moderação.
  - **Push-to-Talk global** (funciona em jogos em tela cheia no app Desktop), **VAD** e **Volume Geral (0%–200%)**.

---

## Como rodar o servidor localmente

```powershell
cd "c:\Antigravity Projects\Open Speak"
npm.cmd install
npm.cmd start
```

Abra `http://localhost:3000`. O **Token de Administrador** (`ADMIN_TOKEN`) aparece no terminal ao iniciar — use-o ao criar sua conta (no campo *Código de Admin*) ou clicando em **Admin** depois de logar para tornar sua conta Administradora permanentemente.

### Variáveis de ambiente úteis (Render / servidor)
- `ADMIN_TOKEN`: código secreto para ativar a primeira conta como **Admin**.
- `INVITE_CODE` *(opcional)*: se definir um valor, somente amigos com esse código conseguem criar conta no servidor.
- `ADMIN_USERNAME` e `ADMIN_PASSWORD` *(opcional)*: cria automaticamente sua conta de administrador na inicialização (útil no plano Free do Render, cujo disco reinicia após hibernação).
- `SERVER_NAME`: nome exibido na barra superior.

---

## Assinatura de Código & Licença

- **Licença:** [MIT License](./LICENSE)
- **Política de Assinatura de Código:** [CODE_SIGNING_POLICY.md](./CODE_SIGNING_POLICY.md)
- *Free code signing provided by [SignPath.io](https://signpath.io), certificate by [SignPath Foundation](https://signpath.org).*
