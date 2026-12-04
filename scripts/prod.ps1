<#
.SYNOPSIS
Runs one database task against the production database.

.DESCRIPTION
Asks for the connection string once (hidden), shows which database it is about
to touch, waits for confirmation, runs the task, and clears the connection
string afterwards. Nothing is written to disk, so there is no file to remember
to delete and nothing that could be committed by accident.

.EXAMPLE
  npm run prod:status                         # read-only: what is pending?
  npm run prod:migrate                        # apply pending migrations
  npm run prod:stripe -- --clinic testclinic  # why can this clinic not take payments?
  npm run prod:apple-pay                      # register Apple Pay domains for live clinics
  npm run prod:items -- --dry-run             # redeemable items for orders paid before the feature
  npm run prod:admin -- --email you@you.com   # create the first platform admin
  npm run prod:reset-admin -- --email you@you.com
  npm run prod:client -- --clinic testclinic --email client@you.com
  npm run prod:clinic-login -- --clinic testclinic   # who can open a clinic's portal
  npm run prod:push-debug -- --clinic testclinic     # why notifications did or didn't arrive
  npm run prod:membership-debug -- --clinic testclinic --item "Bleken Sessie"   # why a member price did or didn't apply
  npm run prod:unrecorded-refunds                   # refunds at Stripe with no row here (W-2)
  npm run prod:storage-check                         # why uploads say storage isn't set up
  npm run prod:reset-all                             # DRY RUN: what a full reset would delete
  npm run prod:reset-all -- --include-admins         # the real thing: every clinic AND every admin

.PARAMETER Task
status | migrate | stripe | apple-pay | items | admin | reset-admin | admins | client | clinic-login | push-debug |
membership-debug | storage-check | unrecorded-refunds | reset-all

reset-all is the destructive one: on its own it only prints what it would
delete, and it deletes nothing unless --include-admins is passed and the
phrase it asks for is typed. See prisma/reset-platform.ts.

.PARAMETER Url
The connection string, for automation. Prefer the prompt: an argument is saved
in your PowerShell history.

.PARAMETER Yes
Skip the confirmation. Intended for scripts, not for day-to-day use.
#>
[CmdletBinding()]
param(
  [Parameter(Position = 0)]
  [ValidateSet("status", "migrate", "stripe", "apple-pay", "items", "admin", "reset-admin", "client", "clinic-login", "push-debug", "membership-debug", "storage-check", "admins", "unrecorded-refunds", "reset-all")]
  [string]$Task = "status",

  [string]$Url,
  [switch]$Yes,

  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$Rest
)

$ErrorActionPreference = "Stop"
Set-Location (Split-Path $PSScriptRoot -Parent)

# This one task isn't a database task at all — it tests S3 storage, and
# prisma/storage-check.ts prompts for its own S3_* values. Asking for a
# Postgres connection string first would be pointless and confusing, so it
# skips the rest of this script entirely.
if ($Task -eq "storage-check") {
  & npx tsx prisma/storage-check.ts
  exit $LASTEXITCODE
}

# Use Neon's direct connection string (the host without "-pooler"): migrations
# take a lock that a pooled connection can fail on.
if (-not $Url) {
  $secure = Read-Host "Production connection string (input hidden)" -AsSecureString
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try { $Url = [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr) }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}
$Url = $Url.Trim()
if (-not $Url) { Write-Host "No connection string given. Nothing was run." -ForegroundColor Yellow; exit 1 }
if ($Url -notmatch '^postgres(ql)?://') {
  Write-Host "That doesn't look like a Postgres connection string. Nothing was run." -ForegroundColor Yellow
  exit 1
}

# Show enough to recognise the database, never the password.
$parsed = [Uri]$Url
$target = "$($parsed.Host) / $($parsed.AbsolutePath.TrimStart('/'))"

$commands = @{
  "status"       = @("npx", "prisma", "migrate", "status")
  "migrate"      = @("npx", "prisma", "migrate", "deploy")
  "stripe"       = @("npx", "tsx", "prisma/stripe-account-status.ts")
  "apple-pay"    = @("npx", "tsx", "prisma/register-apple-pay-domains.ts")
  "items"        = @("npx", "tsx", "prisma/create-redeemable-items.ts")
  "admin"        = @("npx", "tsx", "prisma/create-platform-admin.ts")
  "reset-admin"  = @("npx", "tsx", "prisma/reset-platform-admin-password.ts")
  "client"       = @("npx", "tsx", "prisma/create-client-login.ts")
  "clinic-login" = @("npx", "tsx", "prisma/clinic-login.ts")
  "push-debug"   = @("npx", "tsx", "prisma/push-debug.ts")
  "membership-debug" = @("npx", "tsx", "prisma/membership-debug.ts")
  "admins"       = @("npx", "tsx", "prisma/list-platform-admins.ts")
  "unrecorded-refunds" = @("npx", "tsx", "prisma/unrecorded-refunds.ts")
  "reset-all"    = @("npx", "tsx", "prisma/reset-platform.ts")
}
$command = $commands[$Task]
$exe = $command[0]
# npm passes extra arguments through, so `npm run prod:client -- --clinic x` works.
$commandArgs = @($command[1..($command.Length - 1)]) + @($Rest | Where-Object { $_ })

# "stripe" only writes when asked to store what Stripe says, and "reset-all"
# only when asked to include the admins — without that flag it just counts rows.
$readOnly = $Task -in @("status", "push-debug", "membership-debug", "admins", "unrecorded-refunds") `
  -or ($Task -eq "stripe" -and -not ($Rest -contains "--sync")) `
  -or ($Task -eq "reset-all" -and -not ($Rest -contains "--include-admins"))
Write-Host ""
Write-Host "Task:     $Task" -ForegroundColor Cyan
Write-Host "Database: $target" -ForegroundColor Cyan
if ($Task -eq "reset-all" -and -not $readOnly) {
  Write-Host ""
  Write-Host "This DELETES every clinic and every platform admin on the database above," -ForegroundColor Red
  Write-Host "leaving nobody who can sign in. It keeps only the platform settings." -ForegroundColor Red
  Write-Host "The script will then ask you to type a phrase naming that database host." -ForegroundColor Red
}
if (-not $readOnly -and -not $Yes) {
  $answer = Read-Host 'Type "yes" to continue'
  if ($answer.Trim().ToLower() -ne "yes") { Write-Host "Cancelled. Nothing was changed."; exit 1 }
}

try {
  $env:DATABASE_URL = $Url
  & $exe @commandArgs
  $code = $LASTEXITCODE
} finally {
  # The connection string never outlives this script, even on Ctrl+C.
  Remove-Item Env:\DATABASE_URL -ErrorAction SilentlyContinue
  $Url = $null
  [GC]::Collect()
}

if ($code -ne 0) { Write-Host "`nThat task failed (exit $code)." -ForegroundColor Yellow }
exit $code
