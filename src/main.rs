use tao::{
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoop},
    window::WindowBuilder,
};
use wry::WebViewBuilder;

const HOME_URL: &str = "https://duckduckgo.com";

fn main() -> wry::Result<()> {
    let url = std::env::args().nth(1).unwrap_or_else(|| HOME_URL.to_string());

    let event_loop = EventLoop::new();
    let window = WindowBuilder::new()
        .with_title("vim-browser")
        .build(&event_loop)
        .expect("failed to create window");

    let _webview = WebViewBuilder::new().with_url(&url).build(&window)?;

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;

        if let Event::WindowEvent {
            event: WindowEvent::CloseRequested,
            ..
        } = event
        {
            *control_flow = ControlFlow::Exit;
        }
    });
}
