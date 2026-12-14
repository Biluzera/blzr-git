<#
  Gera um instalador versionado do BLZR Git e (opcional) publica no GitHub Releases,
  de onde o autoupdate do app baixa a nova versão.

    npm run release -- -Version 0.2.0 -Notes "o que mudou"
    npm run release -- -Version 0.2.0 -NoPublish     # só gera o instalador em releases\v0.2.0

  Precisa da chave de assinatura em $HOME\.tauri\blzr-git.key (gerada uma vez; sem ela o
  autoupdate rejeita o pacote). Faça backup dela.
#>
param(
  [Parameter(Mandatory)][ValidatePattern('^\d+\.\d+\.\d+$')][string]$Version,
  [string]$Notes = "",
  [switch]$NoPublish
)
$ErrorActionPreference = "Stop"
$Repo = "Biluzera/blzr-git"
$Root = Split-Path $PSScriptRoot -Parent
Set-Location $Root

$Key = "$HOME\.tauri\blzr-git.key"
if (-not (Test-Path $Key)) { throw "Chave de assinatura não encontrada: $Key" }
if (-not $NoPublish -and (git status --porcelain)) { throw "Há alterações não commitadas. Commite antes de publicar." }
if (-not $NoPublish -and (git tag --list "v$Version")) { throw "A tag v$Version já existe." }

function Set-Text($path, $pattern, $replacement) {
  $full = Join-Path $Root $path
  $c = [IO.File]::ReadAllText($full)
  $n = [regex]::Replace($c, $pattern, $replacement, [Text.RegularExpressions.RegexOptions]::Multiline)
  if ($n -eq $c -and $c -notmatch [regex]::Escape($Version)) { throw "Versão não encontrada em $path" }
  [IO.File]::WriteAllText($full, $n)
}
Set-Text "package.json" '"version":\s*"[^"]*"' "`"version`":  `"$Version`""
Set-Text "src-tauri\tauri.conf.json" '"version":\s*"[^"]*"' "`"version`":  `"$Version`""
Set-Text "src-tauri\Cargo.toml" '^version = "[^"]*"' "version = `"$Version`""

$env:TAURI_SIGNING_PRIVATE_KEY = $Key
$env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = ""
npm run tauri build
if ($LASTEXITCODE) { throw "Build falhou" }

$target = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { "$Root\src-tauri\target" }
$setup = Get-Item "$target\release\bundle\nsis\*_${Version}_x64-setup.exe"
$out = New-Item -ItemType Directory -Force "$Root\releases\v$Version"
$name = "BLZR-Git_${Version}_x64-setup.exe"
Copy-Item $setup.FullName "$out\$name" -Force
Copy-Item "$($setup.FullName).sig" "$out\$name.sig" -Force

$latest = [ordered]@{
  version  = $Version
  notes    = $Notes
  pub_date = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
  platforms = @{ "windows-x86_64" = @{
    signature = (Get-Content "$out\$name.sig" -Raw).Trim()
    url       = "https://github.com/$Repo/releases/download/v$Version/$name"
  } }
}
[IO.File]::WriteAllText("$out\latest.json", ($latest | ConvertTo-Json -Depth 5))
Write-Host "Instalador: $out\$name" -ForegroundColor Green

if ($NoPublish) { return }
git add package.json src-tauri/tauri.conf.json src-tauri/Cargo.toml src-tauri/Cargo.lock
if (git status --porcelain) { git commit -m "chore(blzr-git): release v$Version" }
git tag "v$Version"
git push
git push origin "v$Version"
gh release create "v$Version" "$out\$name" "$out\$name.sig" "$out\latest.json" --repo $Repo --title "BLZR Git $Version" --notes ($(if ($Notes) { $Notes } else { "BLZR Git $Version" }))
Write-Host "Publicado. Os apps instalados vão oferecer a atualização." -ForegroundColor Green
