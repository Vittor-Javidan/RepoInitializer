# RepoInitializer

Aplicativo desktop em Electron e TypeScript focado em inicializar terminais a fim de inicializar repositórios em ordem customizada.

## Executar

```powershell
npm install
npm run dev
```

## Validar e gerar a versão compilada

```powershell
npm test
npm run typecheck
npm run build
npm run preview
```

## Gerar o instalador Windows

```powershell
npm run dist
```

O instalador `.exe` da versão do `package.json` será criado em `release/`.

A configuração é armazenada localmente no diretório de dados do aplicativo Electron.

## Recuperação automática

Nas versões empacotadas/instaladas, as opções da barra lateral permitem iniciar o aplicativo com o Windows, iniciar todos os terminais quando o aplicativo abrir e reiniciar todos os terminais em ordem após uma falha inesperada. Em modo de desenvolvimento (`npm run dev`), o aplicativo abre normalmente, mas não registra inicialização automática no sistema. Durante a inicialização, se um terminal falhar, somente ele será tentado novamente a cada minuto, sem limite de tentativas e sem reiniciar os terminais anteriores.

## Iniciar terminais

O botão **Iniciar terminais** salva a configuração atual e executa os comandos em segundo plano. Terminais com a mesma ordem iniciam em paralelo; a etapa seguinte aguarda os critérios de prontidão configurados (porta local, texto no output ou encerramento bem-sucedido). Cada critério tem um limite de espera de dois minutos.

No Windows, fechar a janela a mantém na bandeja do sistema. Use o ícone da bandeja para reabrir o aplicativo ou sair; ao sair, os processos iniciados pelo aplicativo são encerrados.

## Monitoramento Git

No Windows, o aplicativo inicia minimizado. Em cada cartão, a URL do repositório Git é opcional; quando preenchida, o aplicativo consulta o `HEAD` remoto a cada minuto e compara o commit remoto com o `HEAD` local já na primeira verificação, para atualizar mudanças recebidas enquanto estava fechado. Antes de iniciar os terminais, também confirma que os repositórios configurados estão atualizados. Ao detectar uma alteração, encerra todos os terminais, executa `git fetch` e `git pull` nos repositórios alterados em paralelo, executa `npm install` nos que possuem `package.json` e reinicia os terminais somente após todas as atualizações terminarem. Se alguma atualização ou instalação falhar, os terminais permanecem parados e o aplicativo tenta novamente no próximo ciclo.

A rotina não executa `reset --hard`: se o remoto retroceder para um commit anterior ao branch local, o `fetch` e o `pull` serão executados, mas commits locais mais recentes serão preservados.
