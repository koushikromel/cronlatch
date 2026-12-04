#!/usr/bin/env node
// SPDX-License-Identifier: MIT
import { cli } from "./cli";

cli(process.argv.slice(2)).then((code) => { process.exitCode = code; });
