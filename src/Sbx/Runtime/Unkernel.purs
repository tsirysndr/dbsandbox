module Sbx.Runtime.Unkernel (Options, actions, run) where

import Prelude
import Sbx.Branch.Identity (validName)
import Bsdkrun.Internal (Async, toAff)
import Effect.Aff (Aff)
import Data.Either (Either(..))
import Data.Int (fromString)
import Data.Maybe (Maybe(..), fromMaybe, optional)
import Options.Applicative (Parser, argument, command, eitherReader, help, helper, info, long, metavar, option, progDesc, short, subparser, switch, value)

type Options = { database :: String, action :: String, port :: Int, branch :: String }

actions :: String -> Parser Options
actions database = subparser $
  command "start" (info (helper <*> start database) (progDesc "Boot Alpine and wait for the database to accept connections"))
    <> simple database "stop" "Shut down and retain the data disk"
    <> simple database "status" "Show the database status"
    <> simple database "url" "Print the connection URL"
    <> simple database "logs" "Print the latest boot and database log"
    <> command "branch" (info (helper <*> branch database) (progDesc "List ZFS branches or fork the active database into NAME"))
    <> command "checkout" (info (helper <*> checkout database) (progDesc "Serve the selected ZFS branch on the current port"))
  where
  branch name = ado
    remove <- switch (short 'd' <> long "delete" <> help "Delete an inactive leaf branch")
    target <- optional (argument (eitherReader newName) (metavar "NAME"))
    in { database: name, action: if remove then "delete" else "branch", port: 0, branch: fromMaybe "" target }
  checkout name = ado
    target <- argument (eitherReader (\s -> if s == "main" then Right s else newName s)) (metavar "NAME")
    in { database: name, action: "checkout", port: 0, branch: target }
  newName s = if validName s && s /= "__dbsandbox-import" then Right s else Left "Invalid or reserved branch name"
  simple name action description = command action (info (pure { database: name, action, port: 0, branch: "" }) (progDesc description))
  start name = ado
    port <- option (eitherReader readPort) (long "port" <> metavar "PORT" <> value 0 <> help "Host loopback port (default: the saved or standard database port)")
    in { database: name, action: "start", port, branch: "" }

readPort :: String -> Either String Int
readPort text = case fromString text of
  Just port | port > 0 && port <= 65535 -> Right port
  _ -> Left "Port must be between 1 and 65535"

foreign import runImpl :: Options -> Async Int

run :: Options -> Aff Int
run = toAff <<< runImpl
