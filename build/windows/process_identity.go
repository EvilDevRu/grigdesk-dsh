// Проверка владельца lock для Windows. Вызывается до распаковки рабочего Node.
// Пустой ответ и любой код, кроме 3, не разрешают удалять чужую блокировку.
package main

import (
	"os"
	"strconv"
	"syscall"
)

const (
	queryLimitedInformation = 0x1000
	errorInvalidParameter   = syscall.Errno(87)
	// В прежних файлах хранится DateTime.UtcTicks с 01.01.0001.
	// GetProcessTimes возвращает интервалы той же длины с 01.01.1601.
	filetimeEpoch = 504911232000000000
)

// Оба запроса используют один handle, чтобы повторное назначение PID не
// подменило время старта между чтением метки и проверкой завершения.
func inspect(pid uint32) int {
	handle, err := syscall.OpenProcess(queryLimitedInformation|syscall.SYNCHRONIZE, false, pid)
	if err == errorInvalidParameter {
		return 3
	}
	if err != nil {
		return 1
	}
	defer syscall.CloseHandle(handle)

	var created, exited, kernel, user syscall.Filetime
	if err := syscall.GetProcessTimes(handle, &created, &exited, &kernel, &user); err != nil {
		return 1
	}
	status, err := syscall.WaitForSingleObject(handle, 0)
	if err != nil {
		return 1
	}
	if status == syscall.WAIT_OBJECT_0 {
		return 3
	}
	start := uint64(created.HighDateTime)<<32 | uint64(created.LowDateTime)
	if status != syscall.WAIT_TIMEOUT || start == 0 {
		return 1
	}

	if _, err := os.Stdout.WriteString(strconv.FormatUint(start+filetimeEpoch, 10) + "\n"); err != nil {
		return 1
	}
	return 0
}

// Принимаем один десятичный PID. Ошибка аргументов отлична от
// подтверждённого завершения процесса, чтобы не снимать lock по ошибке.
func main() {
	if len(os.Args) != 2 {
		os.Exit(2)
	}
	pid, err := strconv.ParseUint(os.Args[1], 10, 32)
	if err != nil || pid == 0 {
		os.Exit(2)
	}
	os.Exit(inspect(uint32(pid)))
}
