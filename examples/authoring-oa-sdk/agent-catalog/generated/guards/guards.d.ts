import type { AgentCatalogFrontmatter, AgentProfile, ServiceExposure, SkillSpec, WorkflowContract } from '../types.js';

export declare function isAgentCatalogFrontmatter(data: unknown): data is AgentCatalogFrontmatter;
export declare namespace isAgentCatalogFrontmatter {
  let errors: ReadonlyArray<{ readonly instancePath: string; readonly schemaPath: string; readonly keyword: string; readonly params?: Record<string, unknown>; readonly message?: string }> | null | undefined;
}
export declare function validateAgentCatalogFrontmatter(data: unknown): { readonly valid: true; readonly data: AgentCatalogFrontmatter; readonly errors: null } | { readonly valid: false; readonly errors: ReadonlyArray<{ readonly instancePath: string; readonly schemaPath: string; readonly keyword: string; readonly params?: Record<string, unknown>; readonly message?: string }> };
export declare function assertAgentCatalogFrontmatter(data: unknown): asserts data is AgentCatalogFrontmatter;
export declare function isAgentProfile(data: unknown): data is AgentProfile;
export declare namespace isAgentProfile {
  let errors: ReadonlyArray<{ readonly instancePath: string; readonly schemaPath: string; readonly keyword: string; readonly params?: Record<string, unknown>; readonly message?: string }> | null | undefined;
}
export declare function validateAgentProfile(data: unknown): { readonly valid: true; readonly data: AgentProfile; readonly errors: null } | { readonly valid: false; readonly errors: ReadonlyArray<{ readonly instancePath: string; readonly schemaPath: string; readonly keyword: string; readonly params?: Record<string, unknown>; readonly message?: string }> };
export declare function assertAgentProfile(data: unknown): asserts data is AgentProfile;
export declare function isServiceExposure(data: unknown): data is ServiceExposure;
export declare namespace isServiceExposure {
  let errors: ReadonlyArray<{ readonly instancePath: string; readonly schemaPath: string; readonly keyword: string; readonly params?: Record<string, unknown>; readonly message?: string }> | null | undefined;
}
export declare function validateServiceExposure(data: unknown): { readonly valid: true; readonly data: ServiceExposure; readonly errors: null } | { readonly valid: false; readonly errors: ReadonlyArray<{ readonly instancePath: string; readonly schemaPath: string; readonly keyword: string; readonly params?: Record<string, unknown>; readonly message?: string }> };
export declare function assertServiceExposure(data: unknown): asserts data is ServiceExposure;
export declare function isSkillSpec(data: unknown): data is SkillSpec;
export declare namespace isSkillSpec {
  let errors: ReadonlyArray<{ readonly instancePath: string; readonly schemaPath: string; readonly keyword: string; readonly params?: Record<string, unknown>; readonly message?: string }> | null | undefined;
}
export declare function validateSkillSpec(data: unknown): { readonly valid: true; readonly data: SkillSpec; readonly errors: null } | { readonly valid: false; readonly errors: ReadonlyArray<{ readonly instancePath: string; readonly schemaPath: string; readonly keyword: string; readonly params?: Record<string, unknown>; readonly message?: string }> };
export declare function assertSkillSpec(data: unknown): asserts data is SkillSpec;
export declare function isWorkflowContract(data: unknown): data is WorkflowContract;
export declare namespace isWorkflowContract {
  let errors: ReadonlyArray<{ readonly instancePath: string; readonly schemaPath: string; readonly keyword: string; readonly params?: Record<string, unknown>; readonly message?: string }> | null | undefined;
}
export declare function validateWorkflowContract(data: unknown): { readonly valid: true; readonly data: WorkflowContract; readonly errors: null } | { readonly valid: false; readonly errors: ReadonlyArray<{ readonly instancePath: string; readonly schemaPath: string; readonly keyword: string; readonly params?: Record<string, unknown>; readonly message?: string }> };
export declare function assertWorkflowContract(data: unknown): asserts data is WorkflowContract;
