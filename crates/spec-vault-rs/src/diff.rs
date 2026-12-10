use crate::types::{
    AuthoringSpecIr, IrFieldNode, IrProseSlotNode, VaultCommitDiffReport, VaultCommitRecord,
    VaultFileDiffItem, VaultFileEntry, VaultIrChangeItem, VaultIrDiffReport, VaultSectionDiffItem,
};
use std::collections::{BTreeMap, BTreeSet};

fn diff_fields(
    owner_label: &str,
    base_fields: &[IrFieldNode],
    next_fields: &[IrFieldNode],
    changes: &mut Vec<VaultIrChangeItem>,
) {
    let base_map: BTreeMap<&str, &IrFieldNode> =
        base_fields.iter().map(|f| (f.name.as_str(), f)).collect();
    let next_map: BTreeMap<&str, &IrFieldNode> =
        next_fields.iter().map(|f| (f.name.as_str(), f)).collect();

    for (name, base_field) in &base_map {
        let target = format!("{}.{}", owner_label, name);
        let Some(next_field) = next_map.get(name) else {
            changes.push(VaultIrChangeItem {
                code: "FIELD_REMOVED".to_string(),
                severity: "breaking".to_string(),
                target,
                detail: format!("Field '{}' was removed from {}.", name, owner_label),
            });
            continue;
        };

        if !base_field.required && next_field.required {
            changes.push(VaultIrChangeItem {
                code: "FIELD_MADE_REQUIRED".to_string(),
                severity: "breaking".to_string(),
                target: target.clone(),
                detail: format!("Optional field '{}' became required.", target),
            });
        } else if base_field.required && !next_field.required {
            changes.push(VaultIrChangeItem {
                code: "FIELD_MADE_OPTIONAL".to_string(),
                severity: "non-breaking".to_string(),
                target: target.clone(),
                detail: format!("Required field '{}' became optional.", target),
            });
        }

        if base_field.value_type != next_field.value_type {
            changes.push(VaultIrChangeItem {
                code: "FIELD_TYPE_CHANGED".to_string(),
                severity: "breaking".to_string(),
                target: target.clone(),
                detail: format!(
                    "Field '{}' type changed from '{}' to '{}'.",
                    target, base_field.value_type, next_field.value_type
                ),
            });
        }

        let base_role = base_field
            .semantic
            .as_ref()
            .and_then(|s| s.role.as_deref())
            .unwrap_or("none");
        let next_role = next_field
            .semantic
            .as_ref()
            .and_then(|s| s.role.as_deref())
            .unwrap_or("none");
        if base_role != next_role {
            changes.push(VaultIrChangeItem {
                code: "ROLE_CHANGED".to_string(),
                severity: "breaking".to_string(),
                target: target.clone(),
                detail: format!(
                    "Field '{}' semantic role changed from '{}' to '{}'.",
                    target, base_role, next_role
                ),
            });
        }

        if base_field.pattern != next_field.pattern {
            changes.push(VaultIrChangeItem {
                code: "PATTERN_CHANGED".to_string(),
                severity: "breaking".to_string(),
                target: target.clone(),
                detail: format!(
                    "Field '{}' regex pattern changed from '{}' to '{}'.",
                    target,
                    base_field.pattern.as_deref().unwrap_or("<none>"),
                    next_field.pattern.as_deref().unwrap_or("<none>"),
                ),
            });
        }

        let base_enum: BTreeSet<&str> = base_field.enum_values.iter().map(String::as_str).collect();
        let next_enum: BTreeSet<&str> = next_field.enum_values.iter().map(String::as_str).collect();
        for val in &base_enum {
            if !next_enum.contains(val) {
                changes.push(VaultIrChangeItem {
                    code: "ENUM_VALUE_REMOVED".to_string(),
                    severity: "breaking".to_string(),
                    target: target.clone(),
                    detail: format!("Enum value '{}' was removed from '{}'.", val, target),
                });
            }
        }
        for val in &next_enum {
            if !base_enum.contains(val) {
                changes.push(VaultIrChangeItem {
                    code: "ENUM_VALUE_ADDED".to_string(),
                    severity: "additive".to_string(),
                    target: target.clone(),
                    detail: format!("Enum value '{}' was added to '{}'.", val, target),
                });
            }
        }

        let base_targets: BTreeSet<&str> = base_field
            .semantic
            .as_ref()
            .and_then(|s| s.ref_target.as_ref())
            .map(|rt| rt.target_schemas.iter().map(String::as_str).collect())
            .unwrap_or_default();
        let next_targets: BTreeSet<&str> = next_field
            .semantic
            .as_ref()
            .and_then(|s| s.ref_target.as_ref())
            .map(|rt| rt.target_schemas.iter().map(String::as_str).collect())
            .unwrap_or_default();
        for schema_id in &base_targets {
            if !next_targets.contains(schema_id) {
                changes.push(VaultIrChangeItem {
                    code: "REF_TARGET_REMOVED".to_string(),
                    severity: "breaking".to_string(),
                    target: target.clone(),
                    detail: format!(
                        "Reference target '{}' was removed from '{}'.",
                        schema_id, target
                    ),
                });
            }
        }
        for schema_id in &next_targets {
            if !base_targets.contains(schema_id) {
                changes.push(VaultIrChangeItem {
                    code: "REF_TARGET_ADDED".to_string(),
                    severity: "additive".to_string(),
                    target: target.clone(),
                    detail: format!(
                        "Reference target '{}' was added to '{}'.",
                        schema_id, target
                    ),
                });
            }
        }
    }

    for (name, next_field) in &next_map {
        if base_map.contains_key(name) {
            continue;
        }
        let target = format!("{}.{}", owner_label, name);
        if next_field.required {
            changes.push(VaultIrChangeItem {
                code: "REQUIRED_FIELD_ADDED".to_string(),
                severity: "breaking".to_string(),
                target: target.clone(),
                detail: format!(
                    "New required field '{}' ({}) was added.",
                    target, next_field.value_type
                ),
            });
        } else {
            changes.push(VaultIrChangeItem {
                code: "FIELD_ADDED".to_string(),
                severity: "additive".to_string(),
                target: target.clone(),
                detail: format!(
                    "New optional field '{}' ({}) was added.",
                    target, next_field.value_type
                ),
            });
        }
    }
}

fn diff_prose_slots(
    recipe_id: &str,
    base_slots: &[IrProseSlotNode],
    next_slots: &[IrProseSlotNode],
    changes: &mut Vec<VaultIrChangeItem>,
) {
    let base_map: BTreeMap<&str, &IrProseSlotNode> =
        base_slots.iter().map(|s| (s.id.as_str(), s)).collect();
    let next_map: BTreeMap<&str, &IrProseSlotNode> =
        next_slots.iter().map(|s| (s.id.as_str(), s)).collect();

    for (slot_id, base_slot) in &base_map {
        let target = format!("recipe:{}#{}", recipe_id, slot_id);
        let Some(next_slot) = next_map.get(slot_id) else {
            changes.push(VaultIrChangeItem {
                code: "PROSE_SLOT_REMOVED".to_string(),
                severity: "breaking".to_string(),
                target,
                detail: format!(
                    "Prose slot '{}' was removed from recipe '{}'.",
                    slot_id, recipe_id
                ),
            });
            continue;
        };
        if !base_slot.required && next_slot.required {
            changes.push(VaultIrChangeItem {
                code: "PROSE_SLOT_MADE_REQUIRED".to_string(),
                severity: "breaking".to_string(),
                target,
                detail: format!(
                    "Prose slot '{}' in recipe '{}' became required.",
                    slot_id, recipe_id
                ),
            });
        } else if base_slot.required && !next_slot.required {
            changes.push(VaultIrChangeItem {
                code: "PROSE_SLOT_MADE_OPTIONAL".to_string(),
                severity: "non-breaking".to_string(),
                target,
                detail: format!(
                    "Prose slot '{}' in recipe '{}' became optional.",
                    slot_id, recipe_id
                ),
            });
        }
    }

    for slot_id in next_map.keys() {
        if !base_map.contains_key(slot_id) {
            changes.push(VaultIrChangeItem {
                code: "PROSE_SLOT_ADDED".to_string(),
                severity: "additive".to_string(),
                target: format!("recipe:{}#{}", recipe_id, slot_id),
                detail: format!(
                    "Prose slot '{}' was added to recipe '{}'.",
                    slot_id, recipe_id
                ),
            });
        }
    }
}

pub fn diff_authoring_spec_ir(
    base_ir: Option<&AuthoringSpecIr>,
    next_ir: Option<&AuthoringSpecIr>,
) -> VaultIrDiffReport {
    let base_ir_hash = base_ir.map(|ir| ir.ir_digest.clone());
    let next_ir_hash = next_ir.map(|ir| ir.ir_digest.clone());
    if base_ir.is_none() && next_ir.is_none() {
        return VaultIrDiffReport {
            base_ir_hash: None,
            next_ir_hash: None,
            has_changes: false,
            breaking_count: 0,
            additive_count: 0,
            non_breaking_count: 0,
            recommended_bump: "none".to_string(),
            changes: Vec::new(),
        };
    }

    let mut changes = Vec::new();
    let base_models = base_ir.map(|ir| ir.models.as_slice()).unwrap_or(&[]);
    let next_models = next_ir.map(|ir| ir.models.as_slice()).unwrap_or(&[]);
    let base_recipes = base_ir.map(|ir| ir.recipes.as_slice()).unwrap_or(&[]);
    let next_recipes = next_ir.map(|ir| ir.recipes.as_slice()).unwrap_or(&[]);

    let base_models_map: BTreeMap<&str, _> =
        base_models.iter().map(|m| (m.name.as_str(), m)).collect();
    let next_models_map: BTreeMap<&str, _> =
        next_models.iter().map(|m| (m.name.as_str(), m)).collect();

    for (name, base_model) in &base_models_map {
        let Some(next_model) = next_models_map.get(name) else {
            changes.push(VaultIrChangeItem {
                code: "MODEL_REMOVED".to_string(),
                severity: "breaking".to_string(),
                target: format!("model:{}", name),
                detail: format!("Model '{}' was removed.", name),
            });
            continue;
        };
        diff_fields(
            &format!("model:{}", name),
            &base_model.fields,
            &next_model.fields,
            &mut changes,
        );
    }
    for name in next_models_map.keys() {
        if !base_models_map.contains_key(name) {
            changes.push(VaultIrChangeItem {
                code: "MODEL_ADDED".to_string(),
                severity: "additive".to_string(),
                target: format!("model:{}", name),
                detail: format!("Model '{}' was added.", name),
            });
        }
    }

    let base_recipes_map: BTreeMap<&str, _> =
        base_recipes.iter().map(|r| (r.id.as_str(), r)).collect();
    let next_recipes_map: BTreeMap<&str, _> =
        next_recipes.iter().map(|r| (r.id.as_str(), r)).collect();

    for (id, base_recipe) in &base_recipes_map {
        let Some(next_recipe) = next_recipes_map.get(id) else {
            changes.push(VaultIrChangeItem {
                code: "RECIPE_REMOVED".to_string(),
                severity: "breaking".to_string(),
                target: format!("recipe:{}", id),
                detail: format!("Recipe '{}' was removed.", id),
            });
            continue;
        };
        if base_recipe.graph_role != next_recipe.graph_role {
            changes.push(VaultIrChangeItem {
                code: "ROLE_CHANGED".to_string(),
                severity: "breaking".to_string(),
                target: format!("recipe:{}", id),
                detail: format!(
                    "Recipe '{}' graphRole changed from '{}' to '{}'.",
                    id, base_recipe.graph_role, next_recipe.graph_role
                ),
            });
        }
        diff_fields(
            &format!("recipe:{}.frontmatter", id),
            &base_recipe.frontmatter_fields,
            &next_recipe.frontmatter_fields,
            &mut changes,
        );
        diff_fields(
            &format!("recipe:{}.sections", id),
            &base_recipe.section_fields,
            &next_recipe.section_fields,
            &mut changes,
        );
        diff_prose_slots(
            id,
            &base_recipe.prose_slots,
            &next_recipe.prose_slots,
            &mut changes,
        );
    }
    for id in next_recipes_map.keys() {
        if !base_recipes_map.contains_key(id) {
            changes.push(VaultIrChangeItem {
                code: "RECIPE_ADDED".to_string(),
                severity: "additive".to_string(),
                target: format!("recipe:{}", id),
                detail: format!("Recipe '{}' was added.", id),
            });
        }
    }

    let breaking_count = changes.iter().filter(|c| c.severity == "breaking").count();
    let additive_count = changes.iter().filter(|c| c.severity == "additive").count();
    let non_breaking_count = changes
        .iter()
        .filter(|c| c.severity == "non-breaking")
        .count();
    let has_changes = !changes.is_empty() || base_ir_hash != next_ir_hash;
    let recommended_bump = if breaking_count > 0 {
        "major"
    } else if additive_count > 0 {
        "minor"
    } else if non_breaking_count > 0 || has_changes {
        "patch"
    } else {
        "none"
    };

    VaultIrDiffReport {
        base_ir_hash,
        next_ir_hash,
        has_changes,
        breaking_count,
        additive_count,
        non_breaking_count,
        recommended_bump: recommended_bump.to_string(),
        changes,
    }
}

pub fn diff_file_sections(
    base_file: Option<&VaultFileEntry>,
    next_file: Option<&VaultFileEntry>,
) -> Option<Vec<VaultSectionDiffItem>> {
    let base_sections = base_file.and_then(|f| f.sections.as_deref()).unwrap_or(&[]);
    let next_sections = next_file.and_then(|f| f.sections.as_deref()).unwrap_or(&[]);
    if base_sections.is_empty() && next_sections.is_empty() {
        return None;
    }
    let base_map: BTreeMap<&str, _> = base_sections.iter().map(|s| (s.id.as_str(), s)).collect();
    let next_map: BTreeMap<&str, _> = next_sections.iter().map(|s| (s.id.as_str(), s)).collect();
    let mut diffs = Vec::new();

    for (id, base_sec) in &base_map {
        match next_map.get(id) {
            None => diffs.push(VaultSectionDiffItem {
                id: id.to_string(),
                title: base_sec.title.clone(),
                status: "removed".to_string(),
                base_hash: Some(base_sec.hash.clone()),
                next_hash: None,
            }),
            Some(next_sec) => diffs.push(VaultSectionDiffItem {
                id: id.to_string(),
                title: next_sec.title.clone(),
                status: if base_sec.hash == next_sec.hash {
                    "unchanged".to_string()
                } else {
                    "modified".to_string()
                },
                base_hash: Some(base_sec.hash.clone()),
                next_hash: Some(next_sec.hash.clone()),
            }),
        }
    }
    for (id, next_sec) in &next_map {
        if !base_map.contains_key(id) {
            diffs.push(VaultSectionDiffItem {
                id: id.to_string(),
                title: next_sec.title.clone(),
                status: "added".to_string(),
                base_hash: None,
                next_hash: Some(next_sec.hash.clone()),
            });
        }
    }
    Some(diffs)
}

pub fn diff_vault_commits(
    base_ref: &str,
    target_ref: &str,
    base_commit: Option<&VaultCommitRecord>,
    target_commit: &VaultCommitRecord,
    base_ir: Option<&AuthoringSpecIr>,
    target_ir: Option<&AuthoringSpecIr>,
) -> VaultCommitDiffReport {
    let base_files = base_commit.map(|c| c.files.as_slice()).unwrap_or(&[]);
    let base_map: BTreeMap<&str, _> = base_files.iter().map(|f| (f.path.as_str(), f)).collect();
    let next_map: BTreeMap<&str, _> = target_commit
        .files
        .iter()
        .map(|f| (f.path.as_str(), f))
        .collect();
    let mut file_diffs = Vec::new();

    for (path, base_file) in &base_map {
        match next_map.get(path) {
            None => file_diffs.push(VaultFileDiffItem {
                path: path.to_string(),
                status: "removed".to_string(),
                base_digest: Some(base_file.digest.clone()),
                next_digest: None,
                section_diffs: diff_file_sections(Some(base_file), None),
            }),
            Some(next_file) if base_file.digest != next_file.digest => {
                file_diffs.push(VaultFileDiffItem {
                    path: path.to_string(),
                    status: "modified".to_string(),
                    base_digest: Some(base_file.digest.clone()),
                    next_digest: Some(next_file.digest.clone()),
                    section_diffs: diff_file_sections(Some(base_file), Some(next_file)),
                });
            }
            _ => {}
        }
    }

    for (path, next_file) in &next_map {
        if !base_map.contains_key(path) {
            file_diffs.push(VaultFileDiffItem {
                path: path.to_string(),
                status: "added".to_string(),
                base_digest: None,
                next_digest: Some(next_file.digest.clone()),
                section_diffs: diff_file_sections(None, Some(next_file)),
            });
        }
    }

    file_diffs.sort_by(|a, b| a.path.cmp(&b.path));
    let ir_diff = if base_ir.is_some() || target_ir.is_some() {
        Some(diff_authoring_spec_ir(base_ir, target_ir))
    } else {
        None
    };

    VaultCommitDiffReport {
        base_ref: base_ref.to_string(),
        target_ref: target_ref.to_string(),
        base_commit_id: base_commit.map(|c| c.commit_id.clone()),
        target_commit_id: target_commit.commit_id.clone(),
        file_diffs,
        ir_diff,
    }
}
