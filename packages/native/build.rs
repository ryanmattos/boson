// As funções napi_* e uv_* não são linkadas aqui: elas vêm do próprio executável
// do Node quando o addon é carregado. No Linux isso é o padrão para bibliotecas
// dinâmicas; no macOS o linker precisa ser avisado.
fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rustc-cdylib-link-arg=-undefined");
        println!("cargo:rustc-cdylib-link-arg=dynamic_lookup");
    }
}
