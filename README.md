# RepoInitializer

Aplicativo desktop em Electron e TypeScript para editar e salvar a configuração de inicialização do protótipo.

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
