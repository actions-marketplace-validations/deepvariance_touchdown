//! What the working line says while the model thinks or answers: something from the field, now and then another
//! one. What really happens, such as a command or a test, is always said in plain words.

const THINKING: &[&str] = &[
    "Huddling",
    "Reading the defense",
    "Drawing up a play",
    "Scouting",
    "Lacing up",
    "Checking the playbook",
    "Looking downfield",
    "Calling an audible",
    "Dropping back",
    "Finding the gap",
    "Breaking the huddle",
    "Going long",
    "Watching the tape",
    "Scrambling",
    "Moving the chains",
    "Rolling out",
    "Running a slant",
    "Shifting the line",
];
const WRITING: &[&str] = &[
    "Carrying the ball",
    "Running it in",
    "Throwing it your way",
    "Crossing midfield",
    "Heading for the end zone",
    "Breaking a tackle",
];
/// Long enough to read, and to see that it goes on.
const SECONDS: u64 = 8;

/// The words for `activity`. `play` is another number for each task, so they do not all begin the same way.
pub fn working(activity: &str, play: u64, seconds: u64) -> &str {
    let words = match activity {
        "Thinking" => THINKING,
        "Writing" => WRITING,
        _ => return activity,
    };
    words[(play.wrapping_add(seconds / SECONDS) % words.len() as u64) as usize]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn says_something_else_after_a_while_and_in_the_next_task() {
        assert_eq!(working("Thinking", 0, 0), working("Thinking", 0, SECONDS - 1));
        assert_ne!(working("Thinking", 0, 0), working("Thinking", 0, SECONDS));
        assert_ne!(working("Thinking", 0, 0), working("Thinking", 1, 0));
        assert_ne!(working("Writing", 3, 0), working("Thinking", 3, 0));
        working("Thinking", u64::MAX, u64::MAX);
    }

    #[test]
    fn what_really_happens_stays_plain() {
        for a in ["Writing code", "Preparing a command", "Stopping", "Connecting", "The model is busy"] {
            assert_eq!(working(a, 5, 100), a);
        }
    }

    #[test]
    fn they_fit_into_a_small_window_and_none_comes_twice() {
        let mut all = [THINKING, WRITING].concat();
        assert!(all.iter().all(|w| w.len() <= 24 && w.is_ascii()));
        let n = all.len();
        all.sort();
        all.dedup();
        assert_eq!(all.len(), n);
    }
}
