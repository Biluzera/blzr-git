# BLZR Git

Cliente git desktop leve e rápido (Tauri 2 + Rust + HTML/JS puro, sem framework). Instalador de ~2,3 MB.

## O que faz

- **Repositórios**: vários na barra lateral, adicionar um, adicionar todos de uma pasta (ex.: `D:\GitHub`), clonar, `git init`.
- **Alterações**: status ao vivo (watcher de arquivos), stage/unstage de arquivo, **hunk ou linha** (clique nas linhas +/−, Shift para intervalo), descartar arquivo/hunk/linhas, ignorar arquivo ou extensão, commit, amend, commit & push (Ctrl+Enter).
- **Conflitos**: banner de merge/rebase/cherry-pick/revert em andamento, usar ours/theirs, marcar resolvido, continuar, abortar.
- **Histórico**: grafo de branches, paginação infinita, busca na mensagem, todas as branches; por commit: arquivos e diff, cherry-pick, revert, reset soft/mixed/hard, criar branch ou tag, checkout, abrir no GitHub.
- **Branches & Tags**: checkout (com “levar alterações” ou deixar no stash), criar, renomear, excluir (local e remota), merge, rebase, push, Pull Request no GitHub; tags anotadas, push de tags.
- **Remoto**: fetch (todas, prune), pull (merge ou rebase), push / publicar branch, push force-with-lease, contadores ↑↓, fetch automático a cada 5 min, gerenciar remotes (`origin`/`upstream`).
- **Stash**: criar (com untracked / só staged), aplicar, pop, descartar, criar branch, ver diff.
- **Worktrees**: listar, criar (branch nova ou existente), abrir, travar, prune, remover. Se a worktree tiver junctions/symlinks, o app remove só os links antes, para o `git worktree remove` não apagar o conteúdo para onde eles apontam.
- **Atalhos**: Ctrl+1..5 abas, Ctrl+Shift+P push, Ctrl+Shift+L pull. Abrir no VS Code, Explorer, terminal.
- **Performance**: `⋯ › Otimizar repositório` liga `core.fsmonitor`, `core.untrackedCache` e grava o commit-graph.
- **Autoupdate**: checa o GitHub Releases ao abrir e a cada 6 h; atualiza e reinicia com um clique.

## Desenvolvimento

```powershell
npm install
npm run dev        # app em modo dev
npm test           # testes do stage parcial contra um git real
```

Requisitos: Rust, Node, Git, WebView2 (já vem no Windows 11).

## Release (instalador versionado + autoupdate)

```powershell
npm run release -- -Version 0.2.0 -Notes "o que mudou"
```

Atualiza a versão em `package.json`, `tauri.conf.json` e `Cargo.toml`, gera o instalador NSIS assinado em `releases\v0.2.0\`, cria `latest.json`, commita, cria a tag `v0.2.0` e publica no GitHub Releases de `Biluzera/blzr-git`. Os apps instalados oferecem a atualização sozinhos.

`-NoPublish` só gera o instalador local.

A assinatura usa a chave `%USERPROFILE%\.tauri\blzr-git.key` (sem senha). **Faça backup dela**: sem ela não dá para publicar atualizações que os apps instalados aceitem. O repositório no GitHub precisa ser público, ou o updater não consegue baixar o `latest.json`.

## Como é feito

O backend Rust (`src-tauri/src/lib.rs`) só roda o `git` (sem janela de console, sem editor, sem prompt de senha, com `--no-optional-locks`), vigia a pasta do repo e faz o que o JS não pode (achar repos, links de worktree, `.gitignore`). Todo o parsing fica em `src/main.js` e `src/patch.js`. Login de push/pull é o do próprio git (Git Credential Manager).
