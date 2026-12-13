package orch

import (
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/executor"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/spec"
)

const maxEnvironmentCPU = 10
const maxEnvironmentGiB = 16

var modelID = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]{0,191}$`)

func resources(sp *spec.TaskSpec) (executor.Resources, error) {
	r, ok := executor.Tiers[sp.Executor.Tier]
	if !ok {
		return r, bad("invalid cloud tier")
	}
	env := sp.CloudEnvironment
	if env == nil {
		if sp.Executor.Tier == "daily" && sp.Profile != "daily" {
			return r, bad("daily tier requires a daily profile")
		}
		if sp.Project != nil {
			r.CPU = 0
		} // Project tasks retain their existing CPU shares policy.
		return r, nil
	}
	if sp.Project != nil || sp.Profile != "worker" || sp.Executor.Tier == "daily" {
		return r, bad("自定义环境仅用于普通云会话")
	}
	if strings.TrimSpace(env.Name) == "" || utf8.RuneCountInString(env.Name) > 48 || env.CPU < 1 || env.CPU > maxEnvironmentCPU || env.MemoryGiB < 1 || env.MemoryGiB > maxEnvironmentGiB {
		return r, bad("云环境名称或资源配置超出范围")
	}
	if env.Runtime != "index" && env.Runtime != "dsh" && env.Runtime != "codex" {
		return r, bad("云端没有安装所选运行时")
	}
	if env.ModelSource != "organization" && env.ModelSource != "device" && env.ModelSource != "" || (env.ModelSource == "device") != (env.DeviceChannel != "") || env.DeviceChannel != "" && !regexp.MustCompile("^[a-f0-9]{64}$").MatchString(env.DeviceChannel) {
		return r, bad("模型来源与设备通道不匹配")
	}
	if !modelID.MatchString(env.Model) {
		return r, bad("无效的云会话模型")
	}
	switch env.Effort {
	case "", "off", "low", "high", "max":
	case "minimal", "medium", "xhigh":
		if env.Runtime == "dsh" {
			return r, bad("DSH 不支持所选思考强度")
		}
	default:
		return r, bad("不支持所选思考强度")
	}
	r.CPU = env.CPU
	r.CPUShares = uint64(env.CPU) * 1024
	r.MemoryBytes = int64(env.MemoryGiB) << 30
	return r, nil
}
