---
title: Protocol Transport Adapter Specification
specDomain: transport-adapters
defaultSectionSchema: interface-spec
oaSpecPath: ../../typespec/main.tsp
owner: platform-interface-team
sectionDefaults:
  status: active
---

# [[ProtocolTransportSpec]]

`ProtocolTransportRegistry`가 런타임에 핫스왑하는 3종 전송 프로토콜 어댑터 명세입니다. 상위 개요는 [Interface Management Overview](../design/interface-management-overview.md), API 계약은 [Authoring Interface Spec](./authoring-interface-spec.md)을 참조하세요.

### IF-006 — Fetch HTTP 프로토콜 어댑터

```yaml meta schema=interface-spec
id: IF-006
protocol: http-rest
transportPolicy: http-only
errorContract: HttpTransportError<502|503|504>
designRationale: 실제 TCP 소켓 기반 운영 서버 및 로컬 Node HTTP 목 서버와 표준 fetch 인터페이스로 통신합니다.
slaMs: 1000
```

#### 검증 시나리오

- happy-path

#### 검증 메모

라이브 HTTP 서버(`127.0.0.1:0`) 기동 후 생성 클라이언트의 핫스왑 대상이 되어 정상 응답과 레이턴시 계측이 기록되는지 확인합니다.

### IF-007 — In-Process 0-Socket 프로토콜 어댑터

```yaml meta schema=interface-spec
id: IF-007
protocol: in-process-fetch
transportPolicy: zero-socket-capable
errorContract: InProcessRequestDispatchError
designRationale: 포트 점유나 네트워크 계층 없이 PortableGraphNode.fetch를 직접 호출해 초고속 SQLite 통합 검증과 장애 폴백 타깃을 제공합니다.
slaMs: 100
```

#### 검증 시나리오

- happy-path
- fault-503-failover

#### 검증 메모

메모리 SQLite DB에 적재된 `PortableGraphNode`로 `503` 장애 우회 요청이 자동 전환되어 `200 OK`를 복구하는지 검증합니다.

### IF-008 — In-Memory Mock & Scenario Matrix 어댑터

```yaml meta schema=interface-spec
id: IF-008
protocol: mock-fetch
transportPolicy: swappable
errorContract: ScenarioScriptedResponse<422|503>
designRationale: 시나리오 상태 머신(422->200 시퀀스, 503 장애 주입)을 네트워크 없이 결정적으로 재현합니다.
slaMs: 50
```

#### 검증 시나리오

- happy-path
- validation-422-recovery
- fault-503-failover

#### 검증 메모

`validation-422-recovery` 및 `fault-503-failover` 시나리오가 결정적으로 재현되며 커버리지 및 호출 횟수가 정확히 누적되는지 검증합니다.

---

## Backlinks

### Referenced By

- [[SpecOpsHub]] → docs/README.md:14

### Implemented By

- ProtocolTransportRegistry (IF-006) → src/interface-registry.ts:179
- interface-registry.ts (module) → src/interface-registry.ts:1

