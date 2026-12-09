module writeRecoverySerial {
  import writeRecovery.* from "../../design/behavior/writeRecovery"
  import dispatch_agendaStore as Store from "../../design/.gen/contract"

  def idle: bool = toPerform.union(awaiting) == Set()
  def orphaned: bool = agenda.executing.exclude(toPerform.union(awaiting)) != Set()
  def lateShown: bool = agenda.outcomes.keys().exists(e =>
    agenda.outcomes.get(e) == Store::Outcome_Uncertain and shown(e))

  action serialStep = {
    nondet e = EFFECTS.oneOf()
    nondet req = inflight.union(Set(("", -1))).oneOf()
    nondet takesEffect = Set(true, false).oneOf()
    nondet reply = Set(true, false).oneOf()
    nondet roll = 1.to(6).oneOf()
    any {
      all { idle, toMark == Set(), not(orphaned), not(lateShown), requestWrite(e) },
      all { idle, not(orphaned), not(lateShown), markExecuting(e) },
      performWrite(e),
      confirmWrite(e),
      all { idle, toMark == Set(), reconcile(e) },
      githubHandle(req._1, req._2, takesEffect, reply),
      all { roll == 1, giveUpWaiting(e) },
      all { roll == 2, epoch < 2, toMark == Set(), crash },
    }
  }
}
