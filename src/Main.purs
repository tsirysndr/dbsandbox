module Main (main) where

import Prelude
import Data.Nullable (toMaybe)
import Data.Maybe (Maybe(..))
import Sbx.Platform.Native as N
import Sbx.UI.Control as Control
import Data.Either (Either(..))
import Effect (Effect)
import Effect.Aff (runAff_)
import Effect.Console (error)
import Effect.Exception (message)
import Node.Process (setExitCode)
import Sbx.Database.App as App
import Sbx.Runtime.Unkernel as Unkernel
import Sbx.Cli as Cli
import Sbx.Cli.Help as Help
import Sbx.Cli.Global as Global
import Sbx.Cluster.App as Cluster
import Sbx.Cluster.Worker as ClusterWorker
import Sbx.Cluster.Native as ClusterNative

version :: String
version = "0.2.1"

main :: Effect Unit
main = do
  libkrun <- Help.setup
  worker <- ClusterNative.internalWorker
  case toMaybe worker of
    Just body -> runAff_ finish (ClusterWorker.execute body)
    Nothing -> do
      action <- N.internalAction
      case toMaybe action of
        Just body -> runAff_ finish (Control.execute body)
        Nothing -> do
          selected <- Cli.parseRoot libkrun version
          runAff_ finish case selected of
            Cli.Database profile command -> App.run profile command
            Cli.Global command -> Global.run command
            Cli.Cluster command -> Cluster.run command
            Cli.Unkernel options -> Unkernel.run options
  where
  finish = case _ of
    Left err -> error ("error: " <> message err) *> setExitCode 1
    Right code -> setExitCode code
