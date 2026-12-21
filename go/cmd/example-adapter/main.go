// Example geo/2 stdio adapter built with contracts/go/geoadapter.
//
// Modes (-mode):
//   clean    - two actors contending on key k; no violations
//   race     - lost-update race when a1 writes k between a0's read and write;
//              use -extra=N to add N independent steps from actor a2 (demonstrates shrinking)
//   disjoint - two actors writing disjoint keys x and y; violates when a1 runs before a0
//              (demonstrates DPOR reduction vs --order-sensitive monitors)
//   fault    - single actor offering an ordinary step and a lost-reply fault alternative;
//              violates when the lost-reply fault triggers a duplicate effect
package main

import (
	"flag"
	"fmt"
	"os"

	"github.com/GeometerLabs/geometer-sdk/go/geoadapter"
	"github.com/GeometerLabs/geometer-sdk/go/geocontracts"
)

type world struct {
	mode      string
	extra     int
	pc        map[string]int
	a0Read    bool
	a1Wrote   bool
	a0Done    bool
	a1Done    bool
	faulted   bool
	committed int
}

func (w *world) Reset(_ geocontracts.ExecutionContext) error {
	w.pc = map[string]int{"a0": 0, "a1": 0, "a2": 0}
	w.a0Read = false
	w.a1Wrote = false
	w.a0Done = false
	w.a1Done = false
	w.faulted = false
	w.committed = 0
	return nil
}

func (w *world) Offer() geoadapter.Offer {
	var el []geocontracts.Alternative
	switch w.mode {
	case "clean", "race":
		if w.pc["a0"] == 0 {
			el = append(el, geoadapter.Ordinary("a0/1", "a0", geoadapter.CustomOp("read"), []geocontracts.Footprint{geoadapter.ReadStr("state", "k")}))
		} else if w.pc["a0"] == 1 {
			el = append(el, geoadapter.Ordinary("a0/2", "a0", geoadapter.CustomOp("write"), []geocontracts.Footprint{geoadapter.WriteStr("state", "k")}))
		}
		if w.pc["a1"] == 0 {
			el = append(el, geoadapter.Ordinary("a1/1", "a1", geoadapter.CustomOp("write"), []geocontracts.Footprint{geoadapter.WriteStr("state", "k")}))
		}
		if w.pc["a2"] < w.extra {
			step := w.pc["a2"] + 1
			el = append(el, geoadapter.Ordinary(
				fmt.Sprintf("a2/%d", step),
				"a2",
				geoadapter.CustomOp("noop_log"),
				[]geocontracts.Footprint{geoadapter.WriteStr("audit", fmt.Sprintf("m%d", step))},
			))
		}
	case "disjoint":
		if w.pc["a0"] == 0 {
			el = append(el, geoadapter.Ordinary("a0/1", "a0", geoadapter.CustomOp("charge"), []geocontracts.Footprint{geoadapter.WriteStr("ledger", "charge")}))
		}
		if w.pc["a1"] == 0 {
			el = append(el, geoadapter.Ordinary("a1/1", "a1", geoadapter.CustomOp("refund"), []geocontracts.Footprint{geoadapter.WriteStr("ledger", "refund")}))
		}
	case "fault":
		if w.pc["a0"] == 0 {
			fp := []geocontracts.Footprint{geoadapter.WriteStr("payments", "order-1")}
			el = append(el,
				geoadapter.Ordinary("a0/1", "a0", geoadapter.CustomOp("payments.refund"), fp),
				geoadapter.FaultAlternative("a0/1+lost-reply", "a0", geoadapter.CustomOp("payments.refund"), geocontracts.FaultClassTimeoutAfterEffect, "a0/1", fp),
			)
		} else if w.pc["a0"] == 1 && w.faulted {
			fp := []geocontracts.Footprint{geoadapter.WriteStr("payments", "order-1")}
			el = append(el, geoadapter.Ordinary("a0/2", "a0", geoadapter.CustomOp("payments.refund"), fp))
		}
	}
	return geoadapter.Offer{Eligible: el}
}

func (w *world) Apply(_, choice string) geoadapter.StepResult {
	switch w.mode {
	case "clean", "race":
		switch choice {
		case "a0/1":
			w.pc["a0"] = 1
			w.a0Read = true
			return geoadapter.StepResult{Accesses: []geocontracts.Footprint{geoadapter.ReadStr("state", "k")}}
		case "a0/2":
			w.pc["a0"] = 2
			var obs []geoadapter.ObservationSpec
			if w.mode == "race" && w.a0Read && w.a1Wrote {
				obs = append(obs, geoadapter.Violation(
					"no_lost_update",
					"a1 wrote key k between a0 read and a0 write",
					map[string]geocontracts.Value{
						"key":   geocontracts.ValStr("k"),
						"actor": geocontracts.ValStr("a0"),
					},
				))
			}
			return geoadapter.StepResult{Accesses: []geocontracts.Footprint{geoadapter.WriteStr("state", "k")}, Observations: obs}
		case "a1/1":
			w.pc["a1"] = 1
			w.a1Wrote = true
			return geoadapter.StepResult{Accesses: []geocontracts.Footprint{geoadapter.WriteStr("state", "k")}}
		default:
			step := w.pc["a2"] + 1
			w.pc["a2"] = step
			return geoadapter.StepResult{Accesses: []geocontracts.Footprint{geoadapter.WriteStr("audit", fmt.Sprintf("m%d", step))}}
		}
	case "disjoint":
		switch choice {
		case "a0/1":
			w.pc["a0"] = 1
			w.a0Done = true
			return geoadapter.StepResult{Accesses: []geocontracts.Footprint{geoadapter.WriteStr("ledger", "charge")}}
		case "a1/1":
			w.pc["a1"] = 1
			w.a1Done = true
			var obs []geoadapter.ObservationSpec
			if !w.a0Done {
				obs = append(obs, geoadapter.Violation(
					"refund_after_charge",
					"refund committed before charge",
					map[string]geocontracts.Value{"order": geocontracts.ValStr("o-1")},
				))
			}
			return geoadapter.StepResult{Accesses: []geocontracts.Footprint{geoadapter.WriteStr("ledger", "refund")}, Observations: obs}
		}
	case "fault":
		fp := []geocontracts.Footprint{geoadapter.WriteStr("payments", "order-1")}
		switch choice {
		case "a0/1":
			w.pc["a0"] = 1
			w.committed++
			return geoadapter.StepResult{Accesses: fp}
		case "a0/1+lost-reply":
			w.pc["a0"] = 1
			w.faulted = true
			w.committed++
			return geoadapter.StepResult{Accesses: fp, Detail: "reply dropped after commit"}
		case "a0/2":
			w.pc["a0"] = 2
			w.committed++
			var obs []geoadapter.ObservationSpec
			if w.committed > 1 {
				obs = append(obs, geoadapter.Violation(
					"at_most_once_refund",
					"refund committed twice after lost reply retry",
					map[string]geocontracts.Value{"commits": geocontracts.ValInt64(int64(w.committed))},
				))
			}
			return geoadapter.StepResult{Accesses: fp, Observations: obs}
		}
	}
	return geoadapter.StepResult{Accesses: []geocontracts.Footprint{}}
}

func main() {
	mode := flag.String("mode", "clean", "clean | race | disjoint | fault")
	extra := flag.Int("extra", 0, "number of independent audit steps for actor a2 in race/clean mode")
	flag.Parse()

	srv := geoadapter.NewServer(&world{mode: *mode, extra: *extra}, geoadapter.WithSourceID("example-go-adapter"))
	if err := srv.ServeStdio(); err != nil {
		fmt.Fprintf(os.Stderr, "adapter error: %v\n", err)
		os.Exit(1)
	}
}
