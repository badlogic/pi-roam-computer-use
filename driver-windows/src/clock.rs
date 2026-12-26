//! The computer's clock in microseconds, the one Windows says by when a picture came.

use windows::Win32::System::Performance::{QueryPerformanceCounter, QueryPerformanceFrequency};

/// The time of `ticks`, or now where they are none.
pub fn micros(ticks: Option<i64>) -> u64 {
	let (mut now, mut each_second) = (0, 1);
	unsafe {
		let _ = QueryPerformanceCounter(&mut now);
		let _ = QueryPerformanceFrequency(&mut each_second);
	}
	let ticks = ticks.filter(|ticks| *ticks > 0).unwrap_or(now);
	(i128::from(ticks) * 1_000_000 / i128::from(each_second.max(1))) as u64
}
