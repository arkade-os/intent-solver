# Wallet rebalancing

The admin console's **Wallet** page can replenish configured backend pools
from surplus Arkade funds. Manual transfers and automatic refills share the
same durable transfer journal. A transfer completes when its
destination proves spendable credit of at least the quoted minimum.

The configured rail must provide a rebalance capability. LND exposes separate
**Onchain wallet** (`rail:onchain`) and **Lightning channels**
(`rail:lightning`) pools. A backend with overlapping onchain and Lightning
balances can expose one shared pool; configure one target for that pool.
Unsupported deployments show rebalancing as unavailable.

## Prepare and send a manual transfer

1. Select a **destination pool**, a **deposit route**, and **minimum credit
   (sat)**. The automatic route choice compares the bounded costs of routes
   offered by that pool. Selecting a specific route restricts the quote to it.
2. Set a **destination fee allowance**. It caps what the backend may use to
   claim the deposit; unused allowance becomes additional destination credit.
   Manual quotes start at 1,000 sats and can be adjusted independently of the
   automatic policy.
3. Select **Review quote**. Review the minimum credit, total fee upper bound,
   maximum Arkade debit, route and expiry. The source debit is the authorized
   maximum; actual costs or credited funds can differ within those bounds.
4. Select **Send** under the quote. Follow its state in **transfer history** and
   use **Refresh** to update the display. Each row shows the source, destination,
   expected or confirmed credit, and links to available Arkade and Bitcoin
   transaction evidence. Lightning invoices are not sent to an explorer.

Transfer history stays in a scrollable card. It shows active transfers and the
newest entries first; **Load older** reveals more entries and fetches older pages
on demand.

All amounts are whole satoshis. The backend creates the receive address or
fixed-amount plain Lightning invoice; the browser cannot supply a replacement
destination. Quotes expire within 60 seconds, or earlier if the route or invoice
expires. The review counts down and disables Send at expiry; a fresh quote may
show different fees and must be reviewed again. Sending rechecks the selected
Arkade inputs and reviewed debit bound; prepare a new quote if either changed.
An unsubmitted quote can be cancelled from transfer history.

Submission retries for the same transfer do not create another source spend.
After a timeout, inspect the existing transfer before preparing another one.
Automatic refills wait for any active transfer. A manual transfer may override
one earlier transfer only after it is pending with a known funding transaction
and a fresh checkpoint has observed its source debit. A deferred BTC comparison
can still allow this exact pending-transfer override; it blocks new serial
transfers until the comparison resolves. Select the explicit
override, review a new quote and its fees, then Send. The backend rechecks the
same pending transfer ID before spending and keeps its source coins reserved
through recovery. A second override waits until one transfer finishes.
During an overlap, BTC loss and recovery notices wait until both transfers
settle and balances refresh; raw balances and asset checks continue. The
reviewed fee limits bound what the checkpoint can attribute after settlement,
so small BTC differences within that allowance may need manual inspection.

## Configure automatic refills

Automatic rebalancing starts disabled on a new installation or an upgrade with
no saved policy. Its monetary defaults are all zero; automatic transfers
require explicit configuration. Manual transfers use the reviewed quote and
destination fee allowance instead. The default automatic cooldown is 300 seconds.

| UI field                         | Policy field                  | Meaning                                                                                               |
| -------------------------------- | ----------------------------- | ----------------------------------------------------------------------------------------------------- |
| Arkade reserve (sat)             | `reserveSats`                 | Arkade funds retained in addition to outstanding payout obligations and other inventory reservations. |
| Maximum debit per transfer (sat) | `maxDebitSats`                | Maximum authorized source debit, including fees. Must be positive for automation.                     |
| Maximum debit per 24 hours (sat) | `dailyDebitSats`              | Source debit allowance over a rolling 24-hour window. Must be positive for automation.                |
| Maximum fees (sat)               | `maxFeeSats`                  | Upper bound on total source, route and receiving costs.                                               |
| Maximum fees (basis points)      | `maxFeeBps`                   | Fee limit relative to minimum credited sats; 100 basis points is 1%. Must be between 0 and 10,000.    |
| Minimum transfer (sat)           | `minTransferSats`             | Smallest permitted minimum credit. Must be positive for automation.                                   |
| Cooldown (seconds)               | `cooldownSeconds`             | Delay between automatic attempts, including attempts whose quote fails.                               |
| Minimum trigger (sat)            | `targets[poolId].minimumSats` | Refill only when fresh spendable balance is below this threshold. Zero never triggers automatically.  |
| Refill target (sat)              | `targets[poolId].targetSats`  | Desired spendable pool balance; must exceed the minimum trigger.                                      |

Both fee limits apply to automatic transfers. Setting either fee limit
to zero permits only automatic transfers with no quoted fees. All policy values must be
nonnegative safe integers; zero is permitted for the reserve and cooldown.

Choose values for your deployment, enable **automatic rebalancing**, and save.
Policy changes are stored in the `REBALANCE_POLICY`
settings override and applied to the running service without a restart.
To stop new automatic jobs, uncheck automation and save; existing transfers
continue reconciliation and recovery.

The service evaluates approximately every 60 seconds. It reads balances directly
from the backend and skips unreadable or invalid readings. Among eligible
positive thresholds, the lowest `balance / minimum` is considered first.
The target is a refill goal: source surplus, fees and remaining debit allowance
may require a smaller transfer. Amounts below the configured minimum are skipped.
Before persisting a quote, the source compares bounded input sets using the
quoted total cost. This can use older, cheaper coins instead of paying an
early-spend fee on the largest coin. Automatic fee and debit limits still
apply; an unavailable or unaffordable quote does not send funds.
The panel's **Automatic refill** message explains why an attempt was skipped
or refused and, during cooldown, when the next attempt can begin. A failed
quote does not send funds. The attempt still starts the configured cooldown.

## Lightning counterparty

A Lightning refill requires an external solver offering the Arkade-to-Lightning
corridor. Configure its 64-character hexadecimal **external solver public key**
and websocket **relay URLs**, one per line. The service uses Nostr RFQ transport;
it does not discover or choose a counterparty automatically. Leave both fields
empty if only onchain deposits are needed.

Use another solver identity and a separate wallet with sufficient Lightning
liquidity. The local solver identity is rejected: paying its own deposit invoice
through its own corridor cannot replenish its liquidity. The destination also
needs enough receiving capacity. The service checks the invoice network, amount,
payment hash, expiry and external quote before funding the verified Arkade
lockup. An unavailable counterparty prevents the Lightning route from quoting.

## Track and recover transfers

| State                  | Operator meaning                                                                    |
| ---------------------- | ----------------------------------------------------------------------------------- |
| `quoted`               | Persisted preview; no source submission yet. Can be cancelled.                      |
| `submitting`           | Inputs and maximum debit are claimed before the source call.                        |
| `pending`              | Source funding is recorded; destination confirmation or settlement is still needed. |
| `needs_reconciliation` | Submission outcome is uncertain. The transfer blocks another source spend.          |
| `completed`            | The destination proves credit of at least the promised minimum.                     |
| `refunded`             | Returned source funds have been observed.                                           |
| `failed`               | Definitive failure before spending; no source debit remains charged.                |
| `cancelled`            | An unsubmitted quote was cancelled.                                                 |

LND onchain deposits require the particular destination output to have at least
one confirmation. Lightning receipt is proved by settlement of the destination's
own invoice. Other backends may require confirmations, maturity or a deposit
claim before funds become spendable. A remote status or an unrelated balance
increase alone is insufficient receipt evidence.

The maximum debit is charged when submission begins. Pending, uncertain,
completed and refunded transfers retain that charge for the rolling window;
a refund does not reset the automatic daily allowance. Manual transfers are
not blocked by that allowance, but their charged debits still count against
future automatic attempts. Attempt cooldown and charges
survive restart. A restart during `submitting` moves the transfer to
`needs_reconciliation` and restores its source hold rather than replaying it.

Configured notification sinks report a started transfer, confirmed spendable
credit, uncertain submission, refund, and a failed automatic quote. The start
notice states the authorized maximum debit and minimum expected credit; it
does not claim the destination has received funds. The completion notice gives
the actual credited amount. The journal does not separately record the final
source debit, so the maximum debit and fee limit are bounds, not paid amounts.
The notification queue remains best effort; use transfer history as the durable
record after a notifier outage or process crash.

Ambiguous submissions can require operator investigation. A timeout or elapsed
refund deadline does not clear an uncertain hold. Destination failure does not
itself prove a source refund. Some refund recovery remains shown as `pending`
until returned funds are proved; inspect the recorded error and history.

For an onchain transfer stuck in `needs_reconciliation`, **Resolve failed send**
requires a wallet record proving the original send ended before handing off
forfeit signatures. The solver checks that the original Arkade inputs remain
unspent and the quoted Bitcoin output is absent, using its configured public
Arkade and Bitcoin endpoints. If the checks pass, the solver records the failure
and releases the reservation. The action sends no payment.

### Upgrading from admin-backed recovery

Existing `needs_reconciliation` transfers without wallet evidence keep their
reservations. This includes older sends and sends interrupted before the wallet
could save the evidence. Reconcile those transfers using their original source
and destination records before retrying. Previously resolved entries remain in
transfer history.

Remove the obsolete `rails.arkade.rebalanceRecovery` block and any
`ARKADE_REBALANCE_ADMIN_URL` or `ARKADE_REBALANCE_READ_MACAROON` variables.
The solver warns if it sees the obsolete config block. Startup lists leftover
legacy environment variables by name.

Keep one solver process per source wallet. Back up the deployment's swap and
admin databases together: transfers and route recovery data live in the swap
database; policy lives in the admin settings database. Disable automation before
an operational rollback, and keep a journal-aware version running until active
transfers resolve. Do not delete recovery records to clear a blocked transfer.

This feature does not open or splice channels, rebalance tokens, send to arbitrary
destinations, or automatically move backend funds back into Arkade. Route and
counterparty availability must be verified for the deployment; unit tests do
not establish live liquidity or successful fund movement.
