// Canonical TypeSpec SSOT contract for Shared Declarative Prompt Packs (`md-meta-prompt-pack/v1`).

/** Canonical PromptPack format discriminator literal. */
alias PromptPackFormat = "md-meta-prompt-pack/v1";

/** Role of a reusable prompt fragment. */
alias PromptFragmentRole = "system" | "user";

/** Intended authoring surface for a compiled prompt template. */
alias PromptTemplateKind = "full-document" | "slot-fill" | "review" | "custom";

@doc("Reusable system or user prompt fragment identified within a PromptPack")
model PromptFragmentSpec {
  @doc("Unique fragment identifier within a pack")
  @minLength(1)
  id: string;

  @doc("Message role for this fragment (defaults to 'system')")
  role?: PromptFragmentRole;

  @doc("Human-readable fragment title")
  @minLength(1)
  title: string;

  @doc("Prompt fragment body text (supports {{var}} interpolation)")
  @minLength(1)
  content: string;

  @doc("Optional discovery tags")
  tags?: string[];
}

@doc("Named prompt composition template referencing fragment IDs")
model PromptTemplateSpec {
  @doc("Template identifier referenced by workflows and blueprints")
  @minLength(1)
  id: string;

  @doc("Concise description of when to use this template")
  @minLength(1)
  description: string;

  @doc("Template archetype (defaults to 'custom')")
  kind?: PromptTemplateKind;

  @doc("Ordered list of system fragment IDs")
  systemFragmentIds?: string[];

  @doc("Ordered list of user fragment IDs")
  userFragmentIds?: string[];

  @doc("User body template wrapper (defaults to '{{body}}')")
  bodyTemplate?: string;
}

@doc("Optional mapping from a PromptTemplate ID to a Langfuse hosted prompt")
model LangfusePromptLink {
  @doc("Langfuse prompt name")
  @minLength(1)
  name: string;

  @doc("Optional Langfuse deployment label (e.g. 'production')")
  @minLength(1)
  label?: string;
}

@doc("Shared declarative PromptPack contract supporting inheritance across workflows and platforms")
model PromptPack {
  @doc("Contract format discriminator ('md-meta-prompt-pack/v1')")
  format: PromptPackFormat;

  @doc("Unique PromptPack identifier")
  @minLength(1)
  id: string;

  @doc("Semantic version string")
  @minLength(1)
  version: string;

  @doc("Human-readable pack title")
  @minLength(1)
  title: string;

  @doc("Purpose and scope of this PromptPack")
  @minLength(1)
  description: string;

  @doc("Optional parent pack ID whose fragments and templates are inherited and overridable")
  @minLength(1)
  extendsPackId?: string;

  @doc("Reusable prompt fragments declared or overridden by this pack")
  fragments?: PromptFragmentSpec[];

  @doc("Prompt templates declared or overridden by this pack")
  templates?: PromptTemplateSpec[];

  @doc("Optional mapping from template ID to Langfuse prompt coordinates")
  langfusePromptMapping?: Record<LangfusePromptLink>;
}

@doc("Reference from a blueprint or workflow stage to a PromptPack template")
model PromptSetReference {
  @doc("Target PromptPack ID")
  @minLength(1)
  packId: string;

  @doc("Target template ID inside the resolved PromptPack")
  @minLength(1)
  templateId: string;

  @doc("Additional fragment IDs appended after template fragments")
  extraFragmentIds?: string[];

  @doc("Template interpolation variables")
  variables?: Record<string>;

  @doc("Override Langfuse prompt name for telemetry linking")
  @minLength(1)
  langfusePromptName?: string;

  @doc("Optional inline system instructions appended after fragments")
  inlineAppend?: string;
}
