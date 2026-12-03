# RepoInitializer

Aplicativo desktop em Electron e TypeScript focado em inicializar terminais a fim de inicializar repositórios em ordem customizada.

## Executar

```powershell
npm install
npm run dev
```

## Validar e gerar a versão compilada

```powershell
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

As opções da barra lateral permitem iniciar o aplicativo com o Windows, iniciar todos os terminais quando o aplicativo abrir e reiniciar todos os terminais em ordem após uma falha inesperada. Durante a inicialização, se um terminal falhar, somente ele será tentado novamente a cada minuto, sem limite de tentativas e sem reiniciar os terminais anteriores.

## Iniciar terminais

O botão **Iniciar terminais** salva a configuração atual e executa os comandos em segundo plano. Terminais com a mesma ordem iniciam em paralelo; a etapa seguinte aguarda os critérios de prontidão configurados (porta local, texto no output ou encerramento bem-sucedido). Cada critério tem um limite de espera de dois minutos.

No Windows, fechar a janela a mantém na bandeja do sistema. Use o ícone da bandeja para reabrir o aplicativo ou sair; ao sair, os processos iniciados pelo aplicativo são encerrados.
