/**
 * Global test setup: pin the display time zone to UTC so that tests do not
 * depend on the time zone of the machine they run on. Tests that exercise
 * time zone conversion set their own zone explicitly.
 */
import { setDisplayTimeZone } from "../services/timezone.js";

setDisplayTimeZone("UTC");
