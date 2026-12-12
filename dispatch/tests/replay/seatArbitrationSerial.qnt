module seatArbitrationSerial {
  import seatArbitration.* from "../../design/behavior/seatArbitration"
  import dispatch_coordinator_bridge as Bridge from "../../design/.gen/contract"

  def judgeLive(t: Bridge::TicketId): bool = activeJudge.exists(p => p._2 == t)
  def seatLive(t: Bridge::TicketId): bool = activeWork.exists(p => p._2 == t) or judgeLive(t)
  def registered(t: Bridge::TicketId): bool = t.in(bridge.contractOf.keys())
  def fullyApproved(t: Bridge::TicketId): bool =
    registered(t) and rolesFor(bridge.riskOf.get(t)).subseteq(bridge.approvals.get(t).keys())
  def judgingNow(t: Bridge::TicketId): bool =
    registered(t) and
    not(t.in(readyToWork)) and
    activeJudge.exists(p => p._2 == t and p._4 == bridge.contractOf.get(t) and not(p._1.in(bridge.handedOffSeats)))

  action serialStep = {
    nondet t = TICKETS.oneOf()
    nondet s = SEATS.oneOf()
    nondet risk = RISKS.oneOf()
    nondet verdict = VERDICTS.oneOf()
    nondet tr = readyToJudge.union(Set(("", Bridge::JudgeRole_Verifier))).oneOf()
    nondet w = activeWork.union(Set(("", ""))).oneOf()
    nondet j = activeJudge.union(Set(("", "", Bridge::JudgeRole_Verifier, ""))).oneOf()
    nondet cause = Set(Bridge::Cause_InfraFault, Bridge::Cause_ContractOrExternal).oneOf()
    nondet kind = Set(Bridge::ResolutionKind_Operational, Bridge::ResolutionKind_Normative).oneOf()
    any {
      conveneTicket(t, risk),
      all {
        not(seatLive(t)),
        not(t.in(toGate)),
        not(readyToJudge.exists(p => p._1 == t)),
        not(t.in(readyToMerge)) or fullyApproved(t),
        launchWork(s, t),
      },
      all {
        not(isMerged(w._2)),
        workHandoff(w._1, w._2),
      },
      all {
        not(w._2.in(readyToMerge)),
        not(isMerged(w._2)) or cause == Bridge::Cause_ContractOrExternal,
        workSubmitEscalation(w._1, w._2, cause),
      },
      all {
        not(w._1.in(stopNudges)),
        not(w._2.in(bridge.unimplemented)),
        not(w._2.in(readyToMerge)),
        not(isMerged(w._2)),
        stopHookBlockWork(w._1, w._2),
      },
      stopHookRelease(s),
      seatExitWork(w._1, w._2),
      all {
        registered(t),
        bridge.approvals.get(t).keys() == Set(),
        deterministicGate(t, verdict),
      },
      all {
        not(tr._1.in(bridge.openEscalations)),
        not(activeJudge.exists(p => p._2 == tr._1 and p._3 == tr._2)),
        launchJudge(s, tr._1, tr._2),
      },
      all {
        j.in(activeJudge),
        not(j._2.in(bridge.openEscalations)),
        judgeApprove(j._1, j._2, j._3, j._4),
      },
      seatExitJudge(j._1, j._2, j._3, j._4),
      all {
        (t.in(readyToMerge) and not(t.in(toGate)) and fullyApproved(t)) or
          (not(t.in(readyToMerge)) and not(readyToJudge.exists(p => p._1 == t)) and judgingNow(t) and bridge.approvals.get(t).keys() == Set()),
        escalateDuringMergeOrJudge(t),
      },
      attemptMerge(t),
      all {
        kind == Bridge::ResolutionKind_Operational or
          (registered(t) and not(t.in(opRetryPending)) and bridge.contractOf.get(t) != "c2"),
        fallbackResolve(t, kind),
      },
      fallbackDeclareUnimplemented(t, cause),
    }
  }
}
