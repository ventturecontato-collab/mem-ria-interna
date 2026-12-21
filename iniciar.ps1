# Abre a Memória Ambiente com um clique: liga o cérebro (se ainda não estiver no ar) e abre o app da bandeja
# com o painel. Usado pelo atalho "Memória Ambiente" da Área de Trabalho.
$ErrorActionPreference = "Stop"
$raiz = $PSScriptRoot
$dados = Join-Path $env:LOCALAPPDATA "MemoriaAmbiente"
$app = Join-Path $dados "target\release\memoria-ambiente.exe"
New-Item -ItemType Directory -Force $dados | Out-Null
Add-Type -AssemblyName PresentationFramework

function Test-Cerebro {
    try { (Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:8787/health" -TimeoutSec 2).StatusCode -eq 200 } catch { $false }
}

# 1. cérebro (Node, escondido; o log vai para %LOCALAPPDATA%\MemoriaAmbiente)
if (-not (Test-Cerebro)) {
    $node = (Get-Command node -ErrorAction SilentlyContinue).Source
    if (-not $node) {
        [System.Windows.MessageBox]::Show("Node.js não encontrado. Instale o Node para ligar o cérebro.", "Memória Ambiente") | Out-Null
        exit 1
    }
    Start-Process -FilePath $node -ArgumentList "src/servidor.ts" -WorkingDirectory (Join-Path $raiz "cerebro") `
        -WindowStyle Hidden -RedirectStandardOutput (Join-Path $dados "cerebro.log") -RedirectStandardError (Join-Path $dados "cerebro-erros.log")
    $pronto = $false
    for ($i = 0; $i -lt 40 -and -not $pronto; $i++) { Start-Sleep -Milliseconds 500; $pronto = Test-Cerebro }
    if (-not $pronto) {
        [System.Windows.MessageBox]::Show("O cérebro não respondeu. Veja $dados\cerebro-erros.log (o PostgreSQL está ligado?).", "Memória Ambiente") | Out-Null
    }
}

# 2. app da bandeja (se já estiver aberto, a segunda chamada só mostra o painel)
if (-not (Test-Path $app)) {
    [System.Windows.MessageBox]::Show("App não encontrado em $app. Rode 'cargo build --release -p bandeja' na pasta captura.", "Memória Ambiente") | Out-Null
    exit 1
}
$captura = Join-Path $raiz "captura"
if (-not (Get-Process memoria-ambiente -ErrorAction SilentlyContinue)) {
    Start-Process -FilePath $app -WorkingDirectory $captura
    Start-Sleep -Seconds 3
}
Start-Process -FilePath $app -WorkingDirectory $captura
