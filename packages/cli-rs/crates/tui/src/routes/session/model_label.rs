use std::fmt::Display;

use opencode_api::generated::ModelInfo;

pub(super) fn display_name(models: &[ModelInfo], provider: &str, id: &str, variant: Option<&str>) -> String {
    match find(models, provider, id) {
        Some(model) => with_variant(&model.name, variant),
        None => with_variant(format_args!("{provider}/{id}"), variant),
    }
}

pub(crate) fn with_variant(name: impl Display, variant: Option<&str>) -> String {
    match variant {
        Some(variant) if !variant.is_empty() && variant != "default" => format!("{name} ({variant})"),
        _ => name.to_string(),
    }
}

pub(super) fn find<'a>(models: &'a [ModelInfo], provider: &str, id: &str) -> Option<&'a ModelInfo> {
    models.iter().find(|model| model.provider_id.as_str() == provider && model.id == id)
}
