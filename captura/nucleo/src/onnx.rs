//! Um único ambiente ONNX Runtime por processo (o `ort` recusa um segundo). O VAD e o modelo de voz o compartilham.

use std::sync::OnceLock;

use ort::environment::Environment;

static AMBIENTE: OnceLock<Result<Environment, String>> = OnceLock::new();

pub fn ambiente() -> anyhow::Result<Environment> {
    AMBIENTE
        .get_or_init(|| ort::init().with_name("memoria-ambiente").build().map_err(|e| e.to_string()))
        .clone()
        .map_err(|e| anyhow::anyhow!("ONNX Runtime: {e}"))
}
