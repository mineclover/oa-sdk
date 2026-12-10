// Canonical TypeSpec SSOT contract for Declarative Authoring Guides (`md-meta-authoring-guide/v1`).

import "./procedure-blueprint.v1.tsp";

/** Canonical AuthoringGuideSpec format discriminator literal. */
alias AuthoringGuideFormat = "md-meta-authoring-guide/v1";

/** Severity of an authoring guide rule. */
alias AuthoringGuideSeverity = "error" | "warning" | "info";

/** Benchmark-calibrated GPT-6 model tier. */
alias TieredBenchmarkModel = "gpt-6-luna" | "gpt-6.1-terra" | "gpt-6.2-sol";

/** Supported reasoning_effort levels across GPT-6 tiers. */
alias ReasoningEffortLevel = "none" | "low" | "medium" | "high";

/** Section 6.4 hash specification identifier. */
alias HashSpecId = "hash-spec/v1";

/** Canonical OpenAI API endpoint identifier. */
alias OpenAiApiEndpoint = "/v1/responses";

@doc("Single authoring invariant rule included in rendered guides and LLM prompts")
model AuthoringGuideRule {
  @doc("Stable rule identifier within an authoring guide")
  @minLength(1)
  id: string;

  @doc("Human-readable rule title")
  @minLength(1)
  title: string;

  @doc("Actionable rule explanation")
  @minLength(1)
  summary: string;

  @doc("Rule enforcement severity (defaults to 'error')")
  severity?: AuthoringGuideSeverity;

  @doc("Optional gate error code emitted on violation (e.g. 'HEADING_TARGET_SHADOWS_YAML')")
  @minLength(1)
  gateCode?: string;

  @doc("Optional positive Markdown snippet demonstrating compliant authoring")
  doExample?: string;

  @doc("Optional anti-pattern string (rendered safely inside inline code fences)")
  dontExample?: string;
}

@doc("Copy-paste minimal Markdown skeleton calibrated for 1-shot lightweight model passes")
model AuthoringGuideTemplate {
  @doc("Template identifier")
  @minLength(1)
  id: string;

  @doc("Human-readable template title")
  @minLength(1)
  title: string;

  @doc("Glob pattern of target Markdown documents")
  @minLength(1)
  targetPathPattern: string;

  @doc("Brief authoring guidance shown right above the skeleton")
  @minLength(1)
  instructions: string;

  @doc("Self-contained Markdown skeleton (frontmatter/heading/yaml meta/prose)")
  @minLength(1)
  fencedMarkdown: string;

  @doc("Whether gpt-6-luna with reasoning_effort=none passes 1-shot with this skeleton (defaults to true)")
  lightweightModelReady?: boolean;
}

@doc("Gate failure code mapped to its root cause and immediate fix")
model AuthoringGuideRemediationEntry {
  @doc("Diagnostic or gate failure code")
  @minLength(1)
  code: string;

  @doc("Typical root cause")
  @minLength(1)
  cause: string;

  @doc("Concrete immediate remediation action")
  @minLength(1)
  immediateFix: string;

  @doc("Optional short example fix snippet")
  exampleSnippet?: string;
}

@doc("Stage/criticality routing row for GPT-6 3-tier execution")
model AuthoringGuideRoutingRow {
  @minLength(1)
  stage: string;

  @minLength(1)
  criticality: string;

  primaryModel: TieredBenchmarkModel;
  reasoningEffort: ReasoningEffortLevel;

  @minLength(1)
  escalationLadder: string;

  @minLength(1)
  rationale: string;
}

@doc("Section 6.4 cryptographic integrity contract bound to the authoring guide")
model AuthoringGuideHashPolicy {
  hashSpec: HashSpecId;
  sectionHashAlgorithm: "RapidHash V3 (seed=0, 64-bit, rh3:)";
  docSealAlgorithm: "BLAKE3 (unkeyed, 256-bit, b3:)";
  upstreamPinAlgorithm: "SHA-256 (manifest) + BLAKE3 (transferSeal)";
  notes?: string;
}

@doc("Execution API endpoint, transport, namespace isolation, and root pollution guard policy")
model AuthoringGuideTransportPolicy {
  openaiApiEndpoint: OpenAiApiEndpoint;

  @doc("Must be true; legacy /v1/chat/completions is forbidden")
  forbidLegacyChatCompletions: boolean;

  @minItems(1)
  allowedTransports: StageKind[];

  @minLength(1)
  confNamespaceRule: string;

  @minLength(1)
  zeroRootPollutionRule: string;
}

@doc("Canonical declarative authoring guide specification covering domain rules, copy-paste templates, gate remediation, GPT-6 routing, hash-spec/v1, and 4-transport boundaries")
model AuthoringGuideSpec {
  @doc("Contract format discriminator ('md-meta-authoring-guide/v1')")
  format: AuthoringGuideFormat;

  @doc("Unique authoring guide identifier")
  @minLength(1)
  id: string;

  @doc("Semantic version string")
  @minLength(1)
  version: string;

  @doc("Human-readable guide title")
  @minLength(1)
  title: string;

  @doc("Target authoring domain identifier")
  @minLength(1)
  domain: string;

  @doc("High-level summary of the domain guide")
  @minLength(1)
  description: string;

  @doc("Optional parent guide ID inherited via mergeAuthoringGuideSpecs (e.g. 'core-md-meta-authoring-guide')")
  @minLength(1)
  extendsGuideId?: string;

  @doc("Ordered domain authoring rules (merged by id on inheritance)")
  rules?: AuthoringGuideRule[];

  @doc("Copy-paste minimal templates (merged by id on inheritance)")
  minimalTemplates?: AuthoringGuideTemplate[];

  @doc("Gate failure remediation rows (merged by code on inheritance)")
  remediationTable?: AuthoringGuideRemediationEntry[];

  @doc("GPT-6 3-tier routing policy table")
  routingPolicy?: AuthoringGuideRoutingRow[];

  @doc("Section 6.4 RapidHash V3 + BLAKE3 integrity policy")
  hashIntegrityPolicy?: AuthoringGuideHashPolicy;

  @doc("Responses API & 4-transport isolation policy")
  transportPolicy?: AuthoringGuideTransportPolicy;

  @doc("Optional arbitrary string metadata tags")
  metadata?: Record<string>;
}
