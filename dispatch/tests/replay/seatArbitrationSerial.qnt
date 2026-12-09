module seatArbitrationSerial {
  import seatArbitration.* from "../../design/behavior/seatArbitration"
  import dispatch_coordinator_bridge as Bridge from "../../design/.gen/contract"

  def judgeLive(t: Bridge::TicketId): bool = activeJudge.exists(p => p._2 == t)
  def seatLive(t: Bridge::TicketId): bool = activeWork.exists(p => p._2 == t) or judgeLive(t)
  def registered(t: Bridge::TicketId): bool = t.in(bridge.contractOf.keys())
  def judgingNow(t: Bridge::TicketId): bool =
    registered(t) and
    not(t.in(readyToWork)) and
    activeJudge.exists(p => p._2 == t and p._3 == bridge.contractOf.get(t) and not(p._1.in(bridge.handedOffSeats)))

  action serialStep = {
    nondet t = TICKETS.oneOf()
    nondet s = SEATS.oneOf()
    nondet w = activeWork.union(Set(("", ""))).oneOf()
    nondet j = activeJudge.union(Set(("", "", ""))).oneOf()
    nondet cause = Set(Bridge::Cause_InfraFault, Bridge::Cause_ContractOrExternal).oneOf()
    nondet kind = Set(Bridge::ResolutionKind_Operational, Bridge::ResolutionKind_Normative).oneOf()
    any {
      conveneTicket(t),
      all { not(seatLive(t)), launchWork(s, t) },
      workHandoff(w._1, w._2),
      workSubmitEscalation(w._1, w._2, cause),
      all { not(w._1.in(stopNudges)), not(w._2.in(bridge.unimplemented)), stopHookBlockWork(w._1, w._2) },
      seatExitWork(w._1, w._2),
      all { not(judgeLive(t)), launchJudge(s, t) },
      all {
        j.in(activeJudge),
        not(j._2.in(bridge.openEscalations)),
        not(j._2.in(readyToWork) and j._3 == bridge.contractOf.get(j._2)),
        judgeApprove(j._1, j._2, j._3),
      },
      seatExitJudge(j._1, j._2, j._3),
      all { t.in(readyToMerge) or judgingNow(t), escalateDuringMergeOrJudge(t) },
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
