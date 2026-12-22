#!/usr/bin/env node
import { run } from "../src/init.js";

process.exitCode = await run({ argv: process.argv.slice(2) });
