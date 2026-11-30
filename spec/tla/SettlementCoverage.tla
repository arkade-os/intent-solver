--------------------------- MODULE SettlementCoverage ---------------------------
\* Two rows can refer to one lockup script. Funding units have equal value.
\* Ownership: packages/solver-core/src/core/sendCollateral.ts#openSendCollateral
\* Selection: packages/solver-corridors-evm/src/send/evmArkadeDeps.ts#evmSendArkadeDeps
\* Dispatch and collection: packages/solver-corridors-evm/src/send/evmOrchestrator.ts#EvmSendSwapService

EXTENDS Naturals, FiniteSets

CONSTANTS Intents, EvmIntents, FundingUnits, NoOwner, Required, MaxInputs,
          RequireExclusiveOwner, RequireLiveCover, RequireFullCollection, RequireKnownUnsent

ASSUME /\ NoOwner \notin Intents
       /\ EvmIntents \subseteq Intents
       /\ EvmIntents # {}
       /\ Required \in 1..MaxInputs
       /\ MaxInputs <= Cardinality(FundingUnits)

VARIABLES owner, phase, paused, eligible, adopted, dispatched, coveredWhenSent, pending, received
vars == <<owner, phase, paused, eligible, adopted, dispatched, coveredWhenSent, pending, received>>

Init ==
    /\ owner = NoOwner
    /\ phase = [i \in Intents |-> "quoted"]
    /\ paused = {}
    /\ eligible = FundingUnits
    /\ adopted = [i \in Intents |-> {}]
    /\ dispatched = {}
    /\ coveredWhenSent = {}
    /\ pending = [i \in Intents |-> {}]
    /\ received = [i \in Intents |-> {}]

Reserve(i) ==
    /\ phase[i] = "quoted"
    /\ i \notin paused
    /\ owner = NoOwner \/ owner = i \/ ~RequireExclusiveOwner
    /\ owner' = IF owner = NoOwner THEN i ELSE owner
    /\ phase' = [phase EXCEPT ![i] = "reserved"]
    /\ UNCHANGED <<paused, eligible, adopted, dispatched, coveredWhenSent, pending, received>>

Prepare(i, inputs) ==
    /\ phase[i] = "reserved"
    /\ i \notin paused
    /\ Cardinality(inputs) \in Required..MaxInputs
    /\ adopted' = [adopted EXCEPT ![i] = inputs]
    /\ phase' = [phase EXCEPT ![i] = "prepared"]
    /\ UNCHANGED <<owner, paused, eligible, dispatched, coveredWhenSent, pending, received>>

LiveCover(i) == Cardinality(adopted[i] \cap eligible) >= Required

Dispatch(i) ==
    /\ phase[i] = "prepared"
    /\ i \notin paused
    /\ LiveCover(i) \/ ~RequireLiveCover
    /\ phase' = [phase EXCEPT ![i] = "dispatched"]
    /\ dispatched' = dispatched \cup {i}
    /\ coveredWhenSent' = IF LiveCover(i) THEN coveredWhenSent \cup {i} ELSE coveredWhenSent
    /\ UNCHANGED <<owner, paused, eligible, adopted, pending, received>>

RefuseKnownUnsent(i) ==
    /\ phase[i] \in {"prepared", "dispatched"}
    /\ i \notin paused
    /\ i \notin dispatched \/ ~RequireKnownUnsent
    /\ phase' = [phase EXCEPT ![i] = "refused"]
    /\ UNCHANGED <<owner, paused, eligible, adopted, dispatched, coveredWhenSent, pending, received>>

Retire(unit) ==
    /\ unit \in eligible
    /\ eligible' = eligible \ {unit}
    /\ UNCHANGED <<owner, phase, paused, adopted, dispatched, coveredWhenSent, pending, received>>

StartCollection(i, inputs) ==
    /\ i \in EvmIntents
    /\ phase[i] = "dispatched"
    /\ i \notin paused
    /\ pending[i] = {}
    /\ inputs # {}
    /\ inputs \cap received[i] = {}
    /\ pending' = [pending EXCEPT ![i] = inputs]
    /\ UNCHANGED <<owner, phase, paused, eligible, adopted, dispatched, coveredWhenSent, received>>

ConfirmReceipt(i) ==
    /\ phase[i] = "dispatched"
    /\ i \notin paused
    /\ pending[i] # {}
    /\ received' = [received EXCEPT ![i] = @ \cup pending[i]]
    /\ pending' = [pending EXCEPT ![i] = {}]
    /\ UNCHANGED <<owner, phase, paused, eligible, adopted, dispatched, coveredWhenSent>>

Complete(i) ==
    /\ phase[i] = "dispatched"
    /\ i \notin paused
    /\ pending[i] = {}
    /\ Cardinality(received[i]) > 0
    /\ ~RequireFullCollection \/ Cardinality(received[i]) >= Required
    /\ phase' = [phase EXCEPT ![i] = "complete"]
    /\ UNCHANGED <<owner, paused, eligible, adopted, dispatched, coveredWhenSent, pending, received>>

Pause(i) ==
    /\ phase[i] \in {"reserved", "prepared", "dispatched"}
    /\ i \notin paused
    /\ paused' = paused \cup {i}
    /\ UNCHANGED <<owner, phase, eligible, adopted, dispatched, coveredWhenSent, pending, received>>

Resume(i) ==
    /\ i \in paused
    /\ paused' = paused \ {i}
    /\ UNCHANGED <<owner, phase, eligible, adopted, dispatched, coveredWhenSent, pending, received>>

Next ==
    \/ \E unit \in eligible : Retire(unit)
    \/ \E i \in Intents :
        \/ Reserve(i) \/ Dispatch(i) \/ RefuseKnownUnsent(i)
        \/ \E inputs \in SUBSET eligible : Prepare(i, inputs)
        \/ \E inputs \in SUBSET (eligible \cap adopted[i]) : StartCollection(i, inputs)
        \/ ConfirmReceipt(i) \/ Complete(i) \/ Pause(i) \/ Resume(i)

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ owner \in Intents \cup {NoOwner}
    /\ phase \in [Intents -> {"quoted", "reserved", "prepared", "dispatched", "refused", "complete"}]
    /\ paused \subseteq Intents
    /\ eligible \subseteq FundingUnits
    /\ dispatched \subseteq Intents
    /\ coveredWhenSent \subseteq dispatched
    /\ adopted \in [Intents -> SUBSET FundingUnits]
    /\ pending \in [Intents -> SUBSET FundingUnits]
    /\ received \in [Intents -> SUBSET FundingUnits]
    /\ \A i \in Intents :
        /\ pending[i] \cap received[i] = {}
        /\ (pending[i] \cup received[i]) \subseteq adopted[i]

ExclusivePayout == Cardinality(dispatched) <= 1
PayoutRequiresLiveCover == dispatched \subseteq coveredWhenSent
RefusalRequiresUnsent == \A i \in dispatched : phase[i] # "refused"
CompleteRequiresFullCollection ==
    \A i \in Intents : phase[i] = "complete" => Cardinality(received[i]) >= Required

\* SettlementCoverage.cfg, TLC 2.19 with -workers 2 -coverage 1.
\* 688 distinct states, depth 11, every action covered in under a second.
\* Each guard mutation violated its expected invariant.

=============================================================================
