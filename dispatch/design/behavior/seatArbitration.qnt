// 担心：席位在交接或可受理上报尚未被 Seat Bridge 接纳前退出，或借 CI/上游代码等底层故障直接上报投降（REQ-120、REQ-122）；
// 兜底代理做运维重试时误伤既有评审印记，或规范契约变更后仍凭旧契约上的评审印记放行合并（REQ-121、REQ-123）；
// 高风险工单只集齐白盒评审与黑盒验收中的一个印记就被放行合并（REQ-126）；
// 未在零 token 确定性门禁上全绿的提交仍被排进评审而空烧评审 token，或新提交沿用旧提交的门禁全绿结论放行合并（REQ-130）；
// 或者兜底代理在底层工程故障或尚未穷尽替代方案时终判工单不可实现（REQ-122）。
// 盒子：工作流控制器（含确定性门禁这一步）、工作席位、评审席位与停机拦截钩子（下面的各步）、兜底仲裁（fallbackResolve / fallbackDeclareUnimplemented）
// 以及契约盒子 dispatch_coordinator_bridge；瞬时外部写入失败与并发规范变更分别由控制器的 escalateDuringMergeOrJudge 与兜底的规范裁决代表。
// 角色拆分工作流里，工单交付是一串顺接的步骤（conveneTicket → launchWork → workHandoff → deterministicGate → launchJudge → judgeApprove → attemptMerge），
// workHandoff 把新提交放上待门禁线；deterministicGate 记下它在确定性门禁上的结论，全绿才按工单风险层级为每个要求的评审角色各放一份待评审凭据，
// 未全绿直接放回待执行线返工；每一步从输入线取值、调用 Seat Bridge 端口、把凭据放到下一步的输入线上；
// 席位仅在记入 handedOffSeats 后才能经停机钩子退出。
module seatArbitration {
  import contract.* from "../.gen/contract"
  import Vdm.* from "../.gen/contract"
  import dispatch_coordinator_bridge as Bridge from "../.gen/contract"

  pure val TICKETS = Set("t1", "t2")
  pure val SEATS = Set("s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8")
  pure val RISKS = Set(Bridge::Risk_LowRisk, Bridge::Risk_HighRisk)
  pure val VERDICTS = Set(Bridge::GateVerdict_AllGreen, Bridge::GateVerdict_NotGreen)

  // 每种风险层级在合并前要集齐的评审角色。
  pure def rolesFor(r: Bridge::Risk): Set[Bridge::JudgeRole] =
    if (r == Bridge::Risk_LowRisk) Set(Bridge::JudgeRole_Verifier)
    else Set(Bridge::JudgeRole_Review, Bridge::JudgeRole_Accept)

  var bridge: Bridge::BridgeFacts
  // 控制器各步之间的传递线。
  var readyToWork: Set[Bridge::TicketId]
  var activeWork: Set[(Bridge::SeatId, Bridge::TicketId)]
  // 待门禁线：已交接、等待零 token 确定性门禁结论的工单提交。
  var toGate: Set[Bridge::TicketId]
  // 待开评审线：工单与它的风险层级要求的一个评审角色。
  var readyToJudge: Set[(Bridge::TicketId, Bridge::JudgeRole)]
  var activeJudge: Set[(Bridge::SeatId, Bridge::TicketId, Bridge::JudgeRole, Bridge::ContractId)]
  var readyToMerge: Set[Bridge::TicketId]
  var opRetryPending: Set[Bridge::TicketId]
  // 停机钩子与流转门禁向仍在运行的席位发回的续跑提醒线、停机钩子放行退出的线，以及已退出的席位集合。
  var stopNudges: Set[Bridge::SeatId]
  var exitReleased: Set[Bridge::SeatId]
  var exitedSeats: Set[Bridge::SeatId]
  // 通过合并门禁的工单及其合并时所锚定的规范契约。
  var merged: Set[(Bridge::TicketId, Bridge::ContractId)]
  // 每张工单已完成的独立验证尝试次数（度量）。
  var attempts: Bridge::TicketId -> int
  var lastCall: Call

  def isMerged(t: Bridge::TicketId): bool = merged.exists(p => p._1 == t)
  def seatUsed(s: Bridge::SeatId): bool =
    s.in(bridge.handedOffSeats) or
    s.in(exitedSeats) or
    activeWork.exists(p => p._1 == s) or
    activeJudge.exists(p => p._1 == s)

  // ---------- 契约盒子的反馈线按 VDM post 前进 ----------
  pure def bridgeAfter(s: Bridge::BridgeFacts, call: Call): Bridge::BridgeFacts = match call {
    | dispatch_coordinator_bridge(op) => match op {
        | registerTicket(a) => { ...s,
            contractOf: s.contractOf.put(a.t, a.c),
            riskOf: s.riskOf.put(a.t, a.risk),
            approvals: s.approvals.put(a.t, Map()) }
        | acceptWorkHandoff(a) => { ...s,
            handedOffSeats: s.handedOffSeats.union(Set(a.s)),
            gateGreen: s.gateGreen.exclude(Set(a.t)) }
        | recordGateVerdict(a) =>
            if (a.verdict == Bridge::GateVerdict_AllGreen)
              { ...s, gateGreen: s.gateGreen.union(Set(a.t)) }
            else
              { ...s, gateGreen: s.gateGreen.exclude(Set(a.t)) }
        | recordJudgeApproval(a) =>
            if (a.result == Bridge::GateReply_Accepted)
              { ...s,
                approvals: s.approvals.set(a.t, s.approvals.get(a.t).put(a.role, a.c)),
                handedOffSeats: s.handedOffSeats.union(Set(a.s)) }
            else s
        | submitEscalation(a) =>
            if (a.result == Bridge::GateReply_Accepted)
              { ...s, handedOffSeats: s.handedOffSeats.union(Set(a.s)), openEscalations: s.openEscalations.union(Set(a.t)) }
            else s
        | raiseEffectEscalation(a) => { ...s, openEscalations: s.openEscalations.union(Set(a.t)) }
        | resolveTicket(a) =>
            if (a.kind == Bridge::ResolutionKind_Operational)
              { ...s, openEscalations: s.openEscalations.exclude(Set(a.t)) }
            else
              { ...s,
                contractOf: s.contractOf.put(a.t, a.nextContract),
                approvals: s.approvals.set(a.t, Map()),
                openEscalations: s.openEscalations.exclude(Set(a.t)) }
        | authorizeMerge(_) => s
        | declareUnimplemented(a) =>
            if (a.result == Bridge::GateReply_Accepted)
              { ...s,
                approvals: s.approvals.set(a.t, Map()),
                openEscalations: s.openEscalations.exclude(Set(a.t)),
                unimplemented: s.unimplemented.union(Set(a.t)) }
            else s
      }
    | _ => s
  }

  action settle(call: Call, released: Set[Bridge::SeatId]): bool = all {
    lastCall' = call,
    bridge' = bridgeAfter(bridge, call),
    exitReleased' = released,
  }

  action commit(call: Call): bool = settle(call, exitReleased)

  action init = all {
    bridge' = Bridge::initial,
    readyToWork' = Set(),
    activeWork' = Set(),
    toGate' = Set(),
    readyToJudge' = Set(),
    activeJudge' = Set(),
    readyToMerge' = Set(),
    opRetryPending' = Set(),
    stopNudges' = Set(),
    exitReleased' = Set(),
    exitedSeats' = Set(),
    merged' = Set(),
    attempts' = TICKETS.mapBy(_ => 0),
    lastCall' = NoCall,
  }

  // ---------- 自动建图与工作席位 ----------
  // REQ-121, REQ-126：自动为工单登记初始规范契约与风险层级并放入待执行线。
  action conveneTicket(t: Bridge::TicketId, risk: Bridge::Risk): bool = all {
    not(t.in(bridge.contractOf.keys())),
    readyToWork' = readyToWork.union(Set(t)),
    activeWork' = activeWork, toGate' = toGate, readyToJudge' = readyToJudge, activeJudge' = activeJudge,
    readyToMerge' = readyToMerge, opRetryPending' = opRetryPending,
    stopNudges' = stopNudges, exitedSeats' = exitedSeats, merged' = merged, attempts' = attempts,
    commit(dispatch_coordinator_bridge(Bridge::registerTicket({ t: t, c: "c1", risk: risk }))),
  }

  action launchWork(s: Bridge::SeatId, t: Bridge::TicketId): bool = all {
    t.in(readyToWork),
    not(seatUsed(s)),
    not(t.in(bridge.openEscalations)),
    not(t.in(bridge.unimplemented)),
    not(isMerged(t)),
    readyToWork' = readyToWork.exclude(Set(t)),
    activeWork' = activeWork.union(Set((s, t))),
    toGate' = toGate, readyToJudge' = readyToJudge, activeJudge' = activeJudge,
    readyToMerge' = readyToMerge, opRetryPending' = opRetryPending,
    stopNudges' = stopNudges, exitedSeats' = exitedSeats, merged' = merged, attempts' = attempts,
    commit(NoCall),
  }

  // REQ-120, REQ-130：工作席位提交经验证的交接并记为一次独立尝试；新提交放上待门禁线，旧提交尚未开评的待评审凭据随之作废。
  action workHandoff(s: Bridge::SeatId, t: Bridge::TicketId): bool = all {
    (s, t).in(activeWork),
    not(s.in(bridge.handedOffSeats)),
    not(t.in(bridge.unimplemented)),
    toGate' = toGate.union(Set(t)),
    readyToJudge' = readyToJudge.filter(p => p._1 != t),
    attempts' = attempts.set(t, attempts.get(t) + 1),
    readyToWork' = readyToWork, activeWork' = activeWork, activeJudge' = activeJudge,
    readyToMerge' = readyToMerge, opRetryPending' = opRetryPending,
    stopNudges' = stopNudges, exitedSeats' = exitedSeats, merged' = merged,
    commit(dispatch_coordinator_bridge(Bridge::acceptWorkHandoff({ s: s, t: t }))),
  }

  // REQ-120, REQ-122：工作席位上报时，底层工程故障被桥拒收并发回续跑提醒；外部或契约问题被受理并唤醒兜底。
  action workSubmitEscalation(s: Bridge::SeatId, t: Bridge::TicketId, cause: Bridge::Cause): bool = all {
    (s, t).in(activeWork),
    not(s.in(bridge.handedOffSeats)),
    not(t.in(bridge.unimplemented)),
    val res = if (cause == Bridge::Cause_ContractOrExternal) Bridge::GateReply_Accepted else Bridge::GateReply_Rejected
    all {
      stopNudges' = if (res == Bridge::GateReply_Rejected) stopNudges.union(Set(s)) else stopNudges,
      readyToWork' = readyToWork, activeWork' = activeWork, toGate' = toGate, readyToJudge' = readyToJudge,
      activeJudge' = activeJudge, readyToMerge' = readyToMerge, opRetryPending' = opRetryPending,
      exitedSeats' = exitedSeats, merged' = merged, attempts' = attempts,
      commit(dispatch_coordinator_bridge(Bridge::submitEscalation({ s: s, t: t, cause: cause, result: res }))),
    }
  }

  // REQ-120：原生停机钩子拦截未完成交接的工作席位退出，发回续跑提醒而不放行退出。
  action stopHookBlockWork(s: Bridge::SeatId, t: Bridge::TicketId): bool = all {
    (s, t).in(activeWork),
    not(s.in(bridge.handedOffSeats)),
    stopNudges' = stopNudges.union(Set(s)),
    readyToWork' = readyToWork, activeWork' = activeWork, toGate' = toGate, readyToJudge' = readyToJudge,
    activeJudge' = activeJudge, readyToMerge' = readyToMerge, opRetryPending' = opRetryPending,
    exitedSeats' = exitedSeats, merged' = merged, attempts' = attempts,
    commit(NoCall),
  }

  // REQ-120：原生停机钩子在席位结束一轮时，仅对 Seat Bridge 已接纳其交接或上报的席位放行退出。
  action stopHookRelease(s: Bridge::SeatId): bool = all {
    activeWork.exists(p => p._1 == s) or activeJudge.exists(p => p._1 == s),
    s.in(bridge.handedOffSeats),
    not(s.in(exitReleased)),
    readyToWork' = readyToWork, activeWork' = activeWork, toGate' = toGate, readyToJudge' = readyToJudge,
    activeJudge' = activeJudge, readyToMerge' = readyToMerge, opRetryPending' = opRetryPending,
    stopNudges' = stopNudges, exitedSeats' = exitedSeats, merged' = merged, attempts' = attempts,
    settle(NoCall, exitReleased.union(Set(s))),
  }

  // 工作席位取走停机钩子的放行后退出。
  action seatExitWork(s: Bridge::SeatId, t: Bridge::TicketId): bool = all {
    (s, t).in(activeWork),
    s.in(exitReleased),
    activeWork' = activeWork.exclude(Set((s, t))),
    exitedSeats' = exitedSeats.union(Set(s)),
    readyToWork' = readyToWork, toGate' = toGate, readyToJudge' = readyToJudge, activeJudge' = activeJudge,
    readyToMerge' = readyToMerge, opRetryPending' = opRetryPending,
    stopNudges' = stopNudges, merged' = merged, attempts' = attempts,
    settle(NoCall, exitReleased.exclude(Set(s))),
  }

  // ---------- 零 token 确定性门禁 ----------
  // REQ-126, REQ-130：控制器把当前提交在确定性契约与证据门禁及 CI 测试检查上的结论记入 Seat Bridge；
  // 全绿才按风险层级为每个要求的评审角色放入待评审线，未全绿直接放回待执行线返工，不排任何评审。
  action deterministicGate(t: Bridge::TicketId, verdict: Bridge::GateVerdict): bool = all {
    t.in(toGate),
    not(t.in(bridge.unimplemented)),
    val green = verdict == Bridge::GateVerdict_AllGreen
    all {
      toGate' = toGate.exclude(Set(t)),
      readyToJudge' = if (green) readyToJudge.union(rolesFor(bridge.riskOf.get(t)).map(r => (t, r))) else readyToJudge,
      readyToWork' = if (green) readyToWork else readyToWork.union(Set(t)),
      activeWork' = activeWork, activeJudge' = activeJudge,
      readyToMerge' = readyToMerge, opRetryPending' = opRetryPending,
      stopNudges' = stopNudges, exitedSeats' = exitedSeats, merged' = merged, attempts' = attempts,
      commit(dispatch_coordinator_bridge(Bridge::recordGateVerdict({ t: t, verdict: verdict }))),
    }
  }

  // ---------- 评审席位与过期契约竞争 ----------
  action launchJudge(s: Bridge::SeatId, t: Bridge::TicketId, role: Bridge::JudgeRole): bool = all {
    (t, role).in(readyToJudge),
    not(seatUsed(s)),
    t.in(bridge.contractOf.keys()),
    not(t.in(bridge.unimplemented)),
    not(isMerged(t)),
    val c = bridge.contractOf.get(t)
    all {
      readyToJudge' = readyToJudge.exclude(Set((t, role))),
      activeJudge' = activeJudge.union(Set((s, t, role, c))),
      readyToWork' = readyToWork, activeWork' = activeWork, toGate' = toGate,
      readyToMerge' = readyToMerge, opRetryPending' = opRetryPending,
      stopNudges' = stopNudges, exitedSeats' = exitedSeats, merged' = merged, attempts' = attempts,
      commit(NoCall),
    }
  }

  // REQ-121, REQ-123, REQ-126：在途评审以一个评审角色提交通过结论；若期间发生规范契约变更，旧契约印记被拒绝且不进入合并线。
  action judgeApprove(s: Bridge::SeatId, t: Bridge::TicketId, role: Bridge::JudgeRole, c: Bridge::ContractId): bool = all {
    (s, t, role, c).in(activeJudge),
    not(s.in(bridge.handedOffSeats)),
    not(t.in(bridge.unimplemented)),
    val fresh = bridge.contractOf.get(t) == c
    val res = if (fresh) Bridge::GateReply_Accepted else Bridge::GateReply_Rejected
    all {
      readyToMerge' = if (fresh) readyToMerge.union(Set(t)) else readyToMerge,
      activeJudge' = if (fresh) activeJudge else activeJudge.exclude(Set((s, t, role, c))),
      readyToWork' = readyToWork, activeWork' = activeWork, toGate' = toGate, readyToJudge' = readyToJudge,
      opRetryPending' = opRetryPending, stopNudges' = stopNudges, exitedSeats' = exitedSeats,
      merged' = merged, attempts' = attempts,
      commit(dispatch_coordinator_bridge(Bridge::recordJudgeApproval({ s: s, t: t, role: role, c: c, result: res }))),
    }
  }

  // 评审席位取走停机钩子的放行后退出。
  action seatExitJudge(s: Bridge::SeatId, t: Bridge::TicketId, role: Bridge::JudgeRole, c: Bridge::ContractId): bool = all {
    (s, t, role, c).in(activeJudge),
    s.in(exitReleased),
    activeJudge' = activeJudge.exclude(Set((s, t, role, c))),
    exitedSeats' = exitedSeats.union(Set(s)),
    readyToWork' = readyToWork, activeWork' = activeWork, toGate' = toGate, readyToJudge' = readyToJudge,
    readyToMerge' = readyToMerge, opRetryPending' = opRetryPending,
    stopNudges' = stopNudges, merged' = merged, attempts' = attempts,
    settle(NoCall, exitReleased.exclude(Set(s))),
  }

  // ---------- 瞬时外部写入失败、规范上报与合并门禁 ----------
  // REQ-121：合并阶段遭遇外部写入失败，或评审途中来源规范触发上报，进入待兜底裁决集合。
  action escalateDuringMergeOrJudge(t: Bridge::TicketId): bool = all {
    t.in(readyToMerge) or activeJudge.exists(p => p._2 == t),
    not(t.in(bridge.openEscalations)),
    not(t.in(bridge.unimplemented)),
    not(isMerged(t)),
    opRetryPending' = if (t.in(readyToMerge)) opRetryPending.union(Set(t)) else opRetryPending,
    readyToWork' = readyToWork, activeWork' = activeWork, toGate' = toGate, readyToJudge' = readyToJudge,
    activeJudge' = activeJudge, readyToMerge' = readyToMerge,
    stopNudges' = stopNudges, exitedSeats' = exitedSeats, merged' = merged, attempts' = attempts,
    commit(dispatch_coordinator_bridge(Bridge::raiseEffectEscalation({ t: t }))),
  }

  // REQ-121, REQ-130：合并门禁仅放行当前提交确定性门禁全绿、持有当前规范契约印记且无未决上报的工单。
  action attemptMerge(t: Bridge::TicketId): bool = all {
    t.in(readyToMerge),
    t.in(bridge.contractOf.keys()),
    not(isMerged(t)),
    val ok =
      t.in(bridge.gateGreen) and
      rolesFor(bridge.riskOf.get(t)).subseteq(bridge.approvals.get(t).keys()) and
      not(t.in(bridge.openEscalations)) and
      not(t.in(bridge.unimplemented))
    val res = if (ok) Bridge::GateReply_Accepted else Bridge::GateReply_Rejected
    all {
      readyToMerge' = if (ok or not(t.in(opRetryPending))) readyToMerge.exclude(Set(t)) else readyToMerge,
      merged' = if (ok) merged.union(Set((t, bridge.contractOf.get(t)))) else merged,
      readyToWork' = readyToWork, activeWork' = activeWork, toGate' = toGate, readyToJudge' = readyToJudge,
      activeJudge' = activeJudge, opRetryPending' = opRetryPending,
      stopNudges' = stopNudges, exitedSeats' = exitedSeats, attempts' = attempts,
      commit(dispatch_coordinator_bridge(Bridge::authorizeMerge({ t: t, result: res }))),
    }
  }

  // ---------- 兜底代理仲裁 ----------
  // REQ-121, REQ-123：运维裁决保留评审印记并直接恢复合并，已合并工单上后到的上报只以运维裁决结清且不返工；
  // 规范裁决更新契约、清除旧印记并重新安排工作席位。
  action fallbackResolve(t: Bridge::TicketId, kind: Bridge::ResolutionKind): bool = all {
    t.in(bridge.openEscalations),
    not(t.in(bridge.unimplemented)),
    kind == Bridge::ResolutionKind_Operational or not(isMerged(t)),
    val cur = bridge.contractOf.get(t)
    val nextC = if (kind == Bridge::ResolutionKind_Operational) cur else if (cur == "c1") "c2" else "c1"
    val op = kind == Bridge::ResolutionKind_Operational
    all {
      opRetryPending' = opRetryPending.exclude(Set(t)),
      readyToMerge' = if (op and t.in(opRetryPending)) readyToMerge.union(Set(t)) else readyToMerge,
      readyToWork' = if ((op and t.in(opRetryPending)) or isMerged(t)) readyToWork else readyToWork.union(Set(t)),
      activeWork' = activeWork, toGate' = toGate, readyToJudge' = readyToJudge, activeJudge' = activeJudge,
      stopNudges' = stopNudges, exitedSeats' = exitedSeats, merged' = merged, attempts' = attempts,
      commit(dispatch_coordinator_bridge(Bridge::resolveTicket({ t: t, kind: kind, nextContract: nextC }))),
    }
  }

  // REQ-122, REQ-123：兜底代理请求不可实现终判；底层工程故障或独立尝试不足 2 次时一律拒绝。
  action fallbackDeclareUnimplemented(t: Bridge::TicketId, cause: Bridge::Cause): bool = all {
    t.in(bridge.openEscalations),
    not(t.in(bridge.unimplemented)),
    not(isMerged(t)),
    val exhausted = attempts.get(t) >= 2
    val ok = cause == Bridge::Cause_ContractOrExternal and exhausted
    val res = if (ok) Bridge::GateReply_Accepted else Bridge::GateReply_Rejected
    all {
      opRetryPending' = if (ok) opRetryPending.exclude(Set(t)) else opRetryPending,
      readyToMerge' = if (ok) readyToMerge.exclude(Set(t)) else readyToMerge,
      readyToWork' = if (ok) readyToWork.exclude(Set(t)) else readyToWork,
      toGate' = if (ok) toGate.exclude(Set(t)) else toGate,
      readyToJudge' = if (ok) readyToJudge.filter(p => p._1 != t) else readyToJudge,
      activeWork' = activeWork, activeJudge' = activeJudge,
      stopNudges' = stopNudges, exitedSeats' = exitedSeats, merged' = merged, attempts' = attempts,
      commit(dispatch_coordinator_bridge(Bridge::declareUnimplemented({
        t: t, cause: cause, alternativesExhausted: exhausted, result: res }))),
    }
  }

  // Workflow Controller
  pure val participant_controller = Set("conveneTicket", "launchWork", "deterministicGate", "launchJudge", "escalateDuringMergeOrJudge", "attemptMerge")
  // 工作席位
  pure val participant_workSeat = Set("workHandoff", "workSubmitEscalation", "seatExitWork")
  // 评审席位
  pure val participant_judgeSeat = Set("judgeApprove", "seatExitJudge")
  // 停机拦截钩子
  pure val participant_stopHook = Set("stopHookBlockWork", "stopHookRelease")
  // Fallback Arbiter
  pure val participant_fallback = Set("fallbackResolve", "fallbackDeclareUnimplemented")

  action step = {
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
      launchWork(s, t),
      workHandoff(w._1, w._2),
      workSubmitEscalation(w._1, w._2, cause),
      stopHookBlockWork(w._1, w._2),
      stopHookRelease(s),
      seatExitWork(w._1, w._2),
      deterministicGate(t, verdict),
      launchJudge(s, tr._1, tr._2),
      judgeApprove(j._1, j._2, j._3, j._4),
      seatExitJudge(j._1, j._2, j._3, j._4),
      escalateDuringMergeOrJudge(t),
      attemptMerge(t),
      fallbackResolve(t, kind),
      fallbackDeclareUnimplemented(t, cause),
    }
  }

  // ---------- 性质：写在可观察的线上 ----------
  // REQ-120：任何已退出的席位都先获得了 Seat Bridge 接纳的交接或上报。
  val noUnverifiedSeatExit = exitedSeats.forall(s => s.in(bridge.handedOffSeats))
  // REQ-121, REQ-123, REQ-126：所有已放行合并的工单都集齐了风险层级要求的全部评审角色在当前规范契约上的印记，且未终判不可实现。
  val mergedMatchesCurrentApproval = merged.forall(p =>
    rolesFor(bridge.riskOf.get(p._1)).forall(r =>
      r.in(bridge.approvals.get(p._1).keys()) and bridge.approvals.get(p._1).get(r) == p._2) and
    bridge.contractOf.get(p._1) == p._2 and
    not(p._1.in(bridge.unimplemented)))
  // REQ-122：任何终判不可实现的工单都至少穷尽了 2 次独立验证尝试，且既未合并也不留悬空上报。
  val unimplementedRequiresExhaustion = bridge.unimplemented.forall(t =>
    attempts.get(t) >= 2 and not(isMerged(t)) and not(t.in(bridge.openEscalations)))
  // REQ-130：零 token 确定性门禁先于评审：每一份待开的评审都属于当前提交已在确定性门禁上全绿的工单。
  val reviewOnlyAfterGreenGate = readyToJudge.forall(p => p._1.in(bridge.gateGreen))
  // REQ-130：仍在等门禁结论的新提交从不沿用旧提交的全绿结论，合并门禁只在工单当前提交全绿时放行。
  val mergeOnlyOnCurrentGreenGate = and {
    toGate.forall(t => not(t.in(bridge.gateGreen))),
    match lastCall {
      | dispatch_coordinator_bridge(op) => match op {
          | authorizeMerge(a) => a.result == Bridge::GateReply_Rejected or a.t.in(bridge.gateGreen)
          | _ => true
        }
      | _ => true
    },
  }
  val safety = noUnverifiedSeatExit and mergedMatchesCurrentApproval and unimplementedRequiresExhaustion and
    reviewOnlyAfterGreenGate and mergeOnlyOnCurrentGreenGate

  // ---------- 覆盖目标 ----------
  // REQ-120：未交接的席位被停机钩子拦截后，最终完成交接并安全退出。
  val witnessBlockedStopThenExit = exitedSeats.exists(s => s.in(stopNudges))
  pure val maxSteps_witnessBlockedStopThenExit = 30
  // REQ-121：合并阶段遭遇运维上报后，经运维裁决解除上报，保留原规范契约上的评审印记并留在合并线，不返工。
  val witnessOperationalRetryPreservesApproval = match lastCall {
    | dispatch_coordinator_bridge(op) => match op {
        | resolveTicket(a) =>
            a.kind == Bridge::ResolutionKind_Operational and
            a.t.in(readyToMerge) and
            not(a.t.in(readyToWork)) and
            bridge.approvals.get(a.t).keys().size() > 0
        | _ => false
      }
    | _ => false
  }
  pure val maxSteps_witnessOperationalRetryPreservesApproval = 40
  // REQ-121, REQ-123：评审途中发生规范契约变更，旧契约上的在途评审被桥拒绝。
  val witnessStaleJudgeRejected = match lastCall {
    | dispatch_coordinator_bridge(op) => match op {
        | recordJudgeApproval(a) => a.result == Bridge::GateReply_Rejected
        | _ => false
      }
    | _ => false
  }
  pure val maxSteps_witnessStaleJudgeRejected = 45
  // REQ-121：规范契约更新后，工单在新契约 c2 下重新通过评审并放行合并。
  val witnessMergedOnRevisedContract = merged.exists(p => p._2 == "c2")
  pure val maxSteps_witnessMergedOnRevisedContract = 60
  // REQ-126：高风险工单只凭一个评审角色的印记请求合并，被合并门禁拒绝。
  val witnessHighRiskPartialApprovalRejected = match lastCall {
    | dispatch_coordinator_bridge(op) => match op {
        | authorizeMerge(a) =>
            a.result == Bridge::GateReply_Rejected and
            bridge.riskOf.get(a.t) == Bridge::Risk_HighRisk and
            bridge.approvals.get(a.t).keys().size() == 1 and
            not(a.t.in(bridge.openEscalations))
        | _ => false
      }
    | _ => false
  }
  pure val maxSteps_witnessHighRiskPartialApprovalRejected = 40
  // REQ-126：高风险工单在白盒评审与黑盒验收两个正交印记都落在当前规范契约上之后放行合并。
  val witnessHighRiskMergedAfterBothApprovals = merged.exists(p => bridge.riskOf.get(p._1) == Bridge::Risk_HighRisk)
  pure val maxSteps_witnessHighRiskMergedAfterBothApprovals = 40
  // REQ-123：已合并工单上后到的上报仍由兜底以运维裁决结清，不被悄悄丢下。
  val witnessPostMergeEscalationSettled = match lastCall {
    | dispatch_coordinator_bridge(op) => match op {
        | resolveTicket(a) => isMerged(a.t)
        | _ => false
      }
    | _ => false
  }
  pure val maxSteps_witnessPostMergeEscalationSettled = 80
  // REQ-122：兜底代理仅在穷尽至少 2 次独立验证尝试后成功终判工单不可实现。
  val witnessUnimplementedAfterExhaustion = bridge.unimplemented.size() > 0
  pure val maxSteps_witnessUnimplementedAfterExhaustion = 50
  // REQ-122：底层工程故障触发的上报或不可实现请求被桥拒绝。
  val witnessInfraRejected = match lastCall {
    | dispatch_coordinator_bridge(op) => match op {
        | submitEscalation(a) => a.cause == Bridge::Cause_InfraFault and a.result == Bridge::GateReply_Rejected
        | declareUnimplemented(a) => a.cause == Bridge::Cause_InfraFault and a.result == Bridge::GateReply_Rejected
        | _ => false
      }
    | _ => false
  }
  pure val maxSteps_witnessInfraRejected = 30
  // REQ-130：未在确定性门禁上全绿的提交直接回到待执行线返工，该工单没有任何待开或在途的评审席位，不花评审 token。
  val witnessGateRedReworkWithoutReview = match lastCall {
    | dispatch_coordinator_bridge(op) => match op {
        | recordGateVerdict(a) =>
            a.verdict == Bridge::GateVerdict_NotGreen and
            a.t.in(readyToWork) and
            not(readyToJudge.exists(p => p._1 == a.t)) and
            not(activeJudge.exists(p => p._2 == a.t))
        | _ => false
      }
    | _ => false
  }
  pure val maxSteps_witnessGateRedReworkWithoutReview = 30
  // REQ-130：评审印记已在当前规范契约上集齐，而之后的新提交尚未在确定性门禁上全绿，合并门禁拒绝沿用旧提交的全绿结论。
  val witnessStaleGreenGateBlocksMerge = match lastCall {
    | dispatch_coordinator_bridge(op) => match op {
        | authorizeMerge(a) =>
            a.result == Bridge::GateReply_Rejected and
            not(a.t.in(bridge.gateGreen)) and
            rolesFor(bridge.riskOf.get(a.t)).subseteq(bridge.approvals.get(a.t).keys()) and
            not(a.t.in(bridge.openEscalations)) and
            not(a.t.in(bridge.unimplemented))
        | _ => false
      }
    | _ => false
  }
  pure val maxSteps_witnessStaleGreenGateBlocksMerge = 80
}
